// DSH WebUI 常驻进程客户端
// 通过 dsh web 暴露的 /api RPC 与同一个常驻 Agent/Session 交互，
// 避免每次任务都 spawn `dsh --profile headless` 子进程。
// 对接 dsh 0.1.5+ 的 WebUI：
//   1. 内置 BrowserAuth：/api 需要签名 cookie（令牌取自 `dsh web` 打印的 ?token=，见 dsh-web-auth.js）；
//   2. 接口是 Typert Remote 风格：路径 `<namespace>/<method>`，载荷 `payload.args = { <参数名>: request }`。
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createConnection } = require('node:net');
const { execFile, spawn } = require('child_process');
const { promisify } = require('node:util');
const runNative = promisify(execFile);
const { setTimeout: delay } = require('node:timers/promises');
const { findDshBin, buildDshEnv, writeGeneratedDshSettings, DEFAULT_DSH_HOME } = require('./dsh-client');
const webAuth = require('./dsh-web-auth');
const systemProxy = require('../net/system-proxy');
const { log } = require('../lib/log');
const { loadConfig } = require('../lib/config');
const { ensureSystemPromptPatch, ensureAgentPreset, systemPromptEnv } = require('./system-prompt');
const { ensureBundledPlugins } = require('./dsh-bundled-plugins');

// 内置 DSH 的地址覆盖项必须是小鹈鹕自己的变量。
// 不能沿用环境里的 DSH_WEB_URL：从 DSH / IDE 的集成终端（或任何 DSH 托管的环境）里跑
// `npm start` 时，这个变量指向的是**宿主 DSH 自己占着的端口**，内置 DSH 会去抢同一个
// 端口然后启动失败（"DSH 端口 49672 已被其他进程占用"），用户看到的就是「内置 DSH 起不来」。
const INHERITED_DSH_WEB_URL = process.env.DSH_WEB_URL || '';
const DEFAULT_BASE = process.env.XIAOTIHU_DSH_WEB_URL || 'http://127.0.0.1:18792';
const DEFAULT_PORT = new URL(DEFAULT_BASE).port ? Number(new URL(DEFAULT_BASE).port) : 18792;
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

const sessionCache = new Map();
const workspaceCache = new Map();
const paramNames = new Map();     // 'ns/method' -> 参数名（各控制器不统一：request / _request）

function normalizeBase(base) {
  return String(base || DEFAULT_BASE).replace(/\/+$/, '');
}

let rpcSeq = 0;
function nextRpcId() {
  rpcSeq += 1;
  return 'tinypelican-' + Date.now() + '-' + rpcSeq + '-' + crypto.randomBytes(2).toString('hex');
}

// 带鉴权的 POST：cookie 走缓存（或令牌兑换）；401 时兑换一次再重试。
// 网络层失败（DSH 还没起来 / 刚被重启）会先等它就绪再重试——这是「DSH 没拉起」最常见的表现：
// isReachable 探测通过、但真正请求时连接被拒（fetch failed）。
async function postJson(base, endpoint, message, { timeoutMs = 0, allowReload = true, refreshCookie = true, signal } = {}) {
  const url = `${normalizeBase(base)}/api/${endpoint}`;
  const send = () => {
    signal?.throwIfAborted();
    const headers = { 'Content-Type': 'application/json' };
    const cookie = webAuth.cookieFor(base);
    if (cookie) headers.Cookie = cookie;
    const init = { method: 'POST', headers, body: JSON.stringify(message), signal };
    if (timeoutMs > 0) {
      const ctrl = new AbortController();
      init.signal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      if (timer.unref) timer.unref();
    }
    return fetch(url, init);
  };

  let res;
  try {
    res = await send();
  } catch (e) {
    if (!allowReload || signal?.aborted) throw e;
    // 让 DSH 有机会起来（或等已经在后台启动中的那次完成），再重试一次
    await ensureWebReady({ base, waitMs: 60000 });
    res = await send();
  }
  if (res.status === 401 && refreshCookie) {
    const cookie = await webAuth.ensureCookie({ base, force: true, signal });
    if (cookie) res = await send();
  }
  return res;
}

function envelopeV2(endpoint, request, param = 'request') {
  return {
    type: 'client-request',
    rpcId: nextRpcId(),
    method: endpoint,
    payload: { args: { [param]: request } }
  };
}

async function readEnvelope(res) {
  if (!res.ok) {
    let text = '';
    try { text = await res.text(); } catch {}
    if (res.status === 401) {
      return {
        ok: false,
        status: 401,
        error: `DSH Web API HTTP 401 unauthorized｜${webAuth.unauthorizedHint(res.url || '')}`
      };
    }
    return { ok: false, status: res.status, error: `DSH Web API HTTP ${res.status} ${text.slice(0, 200)}` };
  }
  const data = await res.json().catch(() => null);
  if (!data || data.type !== 'server-response') {
    return { ok: false, status: res.status, error: 'DSH Web API 返回了无法识别的响应' };
  }
  return data.result && data.result.ok
    ? { ok: true, status: res.status, value: data.result.value }
    : {
      ok: false,
      status: res.status,
      code: data.result?.error?.code || '',
      error: (data.result && data.result.error && (data.result.error.message || JSON.stringify(data.result.error))) || 'DSH Web API 业务失败'
    };
}

// Typert Remote 调用：参数名各控制器不统一（request / _request），按服务端提示自动纠正并记住
async function rpcV2(namespace, method, request = {}, base = DEFAULT_BASE, signal) {
  const endpoint = `${namespace}/${method}`;
  const call = (param) => postJson(base, endpoint, envelopeV2(endpoint, request, param), { signal, allowReload: !signal }).then(readEnvelope);

  let result = await call(paramNames.get(endpoint) || 'request');
  const missing = !result.ok && /missing "([_A-Za-z][\w]*)"/.exec(result.error || '');
  if (missing) {
    paramNames.set(endpoint, missing[1]);
    result = await call(missing[1]);
  }
  if (!result.ok && result.status === 404) {
    return { ...result, error: `${result.error}（DSH WebUI 接口不存在：请把 dsh 升级到 0.1.5 及以上）` };
  }
  return result;
}

async function rpcV2WithoutArgs(namespace, method, base = DEFAULT_BASE, signal) {
  const endpoint = `${namespace}/${method}`;
  const message = { type: 'client-request', rpcId: nextRpcId(), method: endpoint, payload: { args: {} } };
  return readEnvelope(await postJson(base, endpoint, message, { signal, allowReload: false }));
}

async function defaultWorkspaceDirectory(signal) {
  const lookup = {
    win32: ['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath([Environment+SpecialFolder]::MyDocuments, [Environment+SpecialFolderOption]::DoNotVerify)']],
    darwin: ['osascript', ['-e', 'POSIX path of (path to documents folder from user domain without folder creation)']],
    linux: ['xdg-user-dir', ['DOCUMENTS']]
  }[process.platform];
  if (!lookup) throw new Error('当前系统没有可用的文档目录。');
  const { stdout } = await runNative(...lookup, { signal, timeout: 5000, windowsHide: true, encoding: 'utf8' });
  const documents = stdout.trimEnd();
  if (!path.isAbsolute(documents) || (process.platform === 'linux' && documents === require('node:os').homedir())) {
    throw new Error('当前系统没有可用的文档目录。');
  }
  return path.join(documents, 'deepseek-harness', 'default-workspace');
}

async function initializeDefaultWorkspace({ base = DEFAULT_BASE, signal, resolveDirectory = defaultWorkspaceDirectory, startWeb = ensureWebReady } = {}) {
  let result;
  try {
    result = await rpcV2WithoutArgs('workspace', 'initializeDefault', base, signal);
  } catch (error) {
    signal?.throwIfAborted();
    const target = new URL(base);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || (error.cause?.code || error.code) !== 'ECONNREFUSED') throw error;
    const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    // Start the bundled service once if it was stopped. Use the existing
    // single-flight startup, without refreshing or restarting a running DSH.
    const ready = await startWeb({ base, port, signal, waitMs: 60000, refreshSettings: false });
    if (!ready.ok) {
      return { ok: false, error: ready.code === 'port-in-use'
        ? `内置 DSH 端口 ${port} 已被其他进程占用。请关闭占用进程或更换内置 DSH 端口。`
        : '内置 DSH 尚未就绪，请稍后重试。' };
    }
    signal?.throwIfAborted();
    try {
      result = await rpcV2WithoutArgs('workspace', 'initializeDefault', base, signal);
    } catch (retryError) {
      if (signal?.aborted) throw retryError;
      return { ok: false, error: '暂时无法连接内置 DSH，请稍后重试。' };
    }
  }
  if (!result.ok) return result;
  if (result.value == null) {
    // Older TinyPelican installs created a workspace before DSH could record
    // its first-use default. Register precisely the same OS Documents folder.
    let directory;
    try {
      directory = await resolveDirectory(signal);
      signal?.throwIfAborted();
      await fs.promises.mkdir(directory, { recursive: true });
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ok: false, error: '无法创建 DSH 默认工作区，请检查系统文档目录。' };
    }
    result = await rpcV2('workspace', 'create', { path: directory }, base, signal);
    if (!result.ok) return result;
  }
  const workspace = result.value?.workspace;
  if (!workspace?.workspaceId || !workspace.path) return { ok: false, error: 'DSH 未返回默认工作区。' };
  return { ok: true, value: { workspaceId: workspace.workspaceId, path: workspace.path, title: workspace.title || '' } };
}

function renameSession({ sessionId, title, base = DEFAULT_BASE, signal } = {}) {
  return rpcV2('session', 'rename', { sessionId, title }, base, signal);
}

function sessionProjections({ sessionId, base = DEFAULT_BASE, signal } = {}) {
  return rpcV2('session', 'projections', { sessionId }, base, signal);
}

// session/create mints a different identity when a named active Session already
// exists. Inspect it first so a core restart never yields a second reply chat.
async function ensureNamedSession({ sessionId, workspaceId, cwd, agentPreset = '', base = DEFAULT_BASE, signal } = {}) {
  const projection = await sessionProjections({ sessionId, base, signal });
  if (!projection.ok && projection.code !== 'session/not-found') return projection;
  if (projection.ok && projection.value !== null) {
    const directory = projection.value?.values?.workingDirectory;
    if (!directory || !cwd || path.relative(cwd, directory)) {
      return { ok: false, error: '联系人会话已存在，但不在当前默认工作区。' };
    }
    if (agentPreset && projection.value.values.agentPreset !== agentPreset) {
      return { ok: false, error: '当前会话未使用深度回复预设，无法安全地自动生成建议。' };
    }
    return { ok: true, value: { title: projection.value.values.title || '' } };
  }
  const created = await rpcV2('session', 'create', { sessionId, workspaceId, ...(agentPreset ? { agentPreset } : {}) }, base, signal);
  if (!created.ok) return created;
  if (created.value?.sessionId !== sessionId) return { ok: false, error: 'DSH 返回了不同的联系人会话。' };
  if (agentPreset && created.value.agentPreset !== agentPreset) return { ok: false, error: 'DSH 未启用深度回复预设。' };
  return { ok: true, value: { title: '' } };
}

async function stageFileForSession(sessionId, attachment, base) {
  const stat = await fs.promises.stat(attachment.path);
  if (!stat.isFile() || stat.size > 100 * 1024 * 1024) throw new Error('DSH 附件必须是 100 MB 以内的普通文件');
  const url = new URL(`${normalizeBase(base)}/api/session/uploadFileBinary`);
  url.searchParams.set('sessionId', sessionId);
  url.searchParams.set('name', attachment.name || path.basename(attachment.path));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  const send = () => {
    const headers = { 'Content-Type': 'application/octet-stream' };
    const cookie = webAuth.cookieFor(base);
    if (cookie) headers.Cookie = cookie;
    return fetch(url, {
      method: 'POST', headers,
      body: fs.createReadStream(attachment.path),
      duplex: 'half', signal: controller.signal
    });
  };
  try {
    let response = await send();
    if (response.status === 401) {
      await response.body?.cancel();
      const cookie = await webAuth.ensureCookie({ base, force: true });
      if (cookie) response = await send();
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`DSH 附件上传失败（HTTP ${response.status}）`);
    }
    const result = await response.json();
    if (!result || !result.ok) throw new Error(result?.error?.message || 'DSH 附件上传失败');
    const staged = result.value;
    if (!staged || typeof staged.receiptId !== 'string' || !staged.receiptId
        || typeof staged.file?.attachmentId !== 'string' || typeof staged.file?.name !== 'string'
        || staged.file.bytes !== stat.size) throw new Error('DSH 附件上传返回了无效凭证');
    return { type: 'file', receiptId: staged.receiptId };
  } finally {
    clearTimeout(timer);
  }
}

// 会话 id 代次：同一条会话 key 永远映射同一个 id（会话历史靠它续上）。
// v2 那批会话的文件被从 DSH 外部清掉过，DSH 里仍记着这些 id 但落盘会 ENOENT，
// 所以整体换到 v3；以后再遇到「会话文件被绕过 DSH 删除」，把这一个常量 +1 即可。
// v5：人设改成由 agent preset 提供。preset 是**会话创建时**读的，已存在的会话
// 仍停在它当初据以组装的 standard preset 上，所以必须换代次才能让新会话用上。
const SESSION_GENERATION = 'v5-agent-preset';

function sessionIdForUser(userId, prefix = `tinypelican-wechat-${SESSION_GENERATION}`, salt = '') {
  const material = `${salt || ''}\n${String(userId || 'default')}`;
  const safe = crypto.createHash('sha1').update(material).digest('hex').slice(0, 12);
  return `session-${prefix}-${safe}`;
}

// 统一入口：kind = 'main'（看板/微信主会话）| 'wechat'（微信兜底回复）
function conversationSessionId(sessionKey, cwd, kind = 'main') {
  return sessionIdForUser(sessionKey, `tinypelican-${kind}-${SESSION_GENERATION}`, cwd);
}

// 确保项目目录已注册为 DSH Web workspace；对已存在路径幂等。
async function ensureWorkspace({ cwd = PROJECT_ROOT, base = DEFAULT_BASE } = {}) {
  const key = `${base}|${cwd}`;
  if (workspaceCache.has(key)) return { ok: true, value: { workspaceId: workspaceCache.get(key) } };

  const r = await rpcV2('workspace', 'create', { path: cwd }, base);
  if (r.ok && r.value && r.value.workspace && r.value.workspace.workspaceId) {
    workspaceCache.set(key, r.value.workspace.workspaceId);
    return { ok: true, value: { workspaceId: r.value.workspace.workspaceId } };
  }
  return r;
}

// 创建/复用会话。对同一 sessionId + workspace/cwd 是幂等恢复。
async function ensureSession({ sessionId, cwd = PROJECT_ROOT, base = DEFAULT_BASE } = {}) {
  const key = `${base}|${sessionId}|${cwd}`;
  if (sessionCache.has(key)) return { ok: true, value: { sessionId } };
  const createSession = (payload) => rpcV2('session', 'create', payload, base);

  // 先确保项目路径是 DSH Web workspace，再创建/恢复 session。
  const ws = await ensureWorkspace({ cwd, base });
  if (ws.ok) {
    const r = await createSession({
      sessionId,
      workspaceId: ws.value.workspaceId
    });
    if (r.ok) {
      sessionCache.set(key, r.value.sessionId || sessionId);
      return { ok: true, value: { sessionId: r.value.sessionId || sessionId } };
    }
    return r;
  }

  // workspace 注册失败时回退为 cwd 创建，尽量不中断。
  const fallback = await createSession({ sessionId, cwd });
  if (fallback.ok) sessionCache.set(key, fallback.value.sessionId || sessionId);
  return fallback;
}

// 读会话历史：session/page 需要先要一个游标（取事件的当前序号）
// 注意 maxMessages 要小：page 是「从末尾往回数 N 条消息」，N 大一次能拉回上兆字节
// （一个会话里 request/context、assistant/message 这类事件都很胖），轮询时会把 DSH 拖慢。
async function sessionHistory({ sessionId, maxMessages = 4, base = DEFAULT_BASE } = {}) {
  const cursor = await sessionCursor({ sessionId, base });
  if (cursor < 0) return { ok: true, value: { events: [] } };
  const page = await rpcV2('session', 'page', {
    address: { kind: 'session', sessionId },
    throughSeq: cursor,
    maxMessages
  }, base);
  if (!page.ok) return page;
  const records = (page.value && page.value.records) || [];
  // 统一成 { events: [{ event }] }，上层的事件解析逻辑与旧接口保持一致
  return { ok: true, value: { events: records.map((r) => ({ event: r.event })) } };
}

// 会话当前事件游标：用一次「故意越界」的 page 问出来——服务端会回
// `through seq N is past cursor C`，比 session/list（一次返回全部 50+ 会话、近百 KB）轻得多。
async function sessionCursor({ sessionId, base = DEFAULT_BASE } = {}) {
  const probe = await rpcV2('session', 'page', {
    address: { kind: 'session', sessionId },
    throughSeq: Number.MAX_SAFE_INTEGER,
    maxMessages: 1
  }, base);
  const m = /past cursor (-?\d+)/.exec((probe && probe.error) || '');
  return m ? Number(m[1]) : -1;
}

// 发消息：新版必须带 requestId。
// 会话在 DSH 侧被清掉/删除时（比如用户手动清了对话），这里自动重建一次再重试，
// 否则那条消息会直接失败、而且要等核心重启才能恢复。
async function promptContent(text, attachments = [], sessionId = '', base = DEFAULT_BASE) {
  const content = [{ type: 'text', text }];
  let imageBytes = 0;
  let imageCount = 0;
  for (const attachment of Array.isArray(attachments) ? attachments : []) {
    if (!attachment || attachment.status === 'failed' || !attachment.path) continue;
    if (attachment.kind !== 'image') {
      content.push(await stageFileForSession(sessionId, attachment, base));
      continue;
    }
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(attachment.mimeType)) continue;
    if (imageCount >= 4) continue;
    try {
      const stat = await fs.promises.stat(attachment.path);
      if (!stat.isFile() || stat.size > 10 * 1024 * 1024 || imageBytes + stat.size > 20 * 1024 * 1024) continue;
      const data = await fs.promises.readFile(attachment.path);
      if (data.length > 10 * 1024 * 1024 || imageBytes + data.length > 20 * 1024 * 1024) continue;
      content.push({ type: 'image', mediaType: attachment.mimeType, data: data.toString('base64'), name: attachment.name || path.basename(attachment.path) });
      imageCount += 1;
      imageBytes += data.length;
    } catch {
      continue;
    }
  }
  return content;
}

async function sessionPrompt({ sessionId, text, attachments = [], mode = 'queue', base = DEFAULT_BASE, cwd = '' } = {}) {
  attachments = Array.isArray(attachments) ? attachments : [];
  if (attachments.some(attachment => attachment && attachment.kind !== 'image' && attachment.status !== 'failed' && attachment.path)) {
    const ensured = await ensureSession({ sessionId, cwd: cwd || PROJECT_ROOT, base });
    if (!ensured.ok) return ensured;
  }
  let content;
  try {
    content = await promptContent(text, attachments, sessionId, base);
  } catch (error) {
    return { ok: false, error: 'DSH 附件接收失败：' + (error.message || error) };
  }
  const request = {
    requestId: nextRpcId(),
    sessionId,
    mode,
    content
  };
  const first = await rpcV2('session', 'prompt', request, base);
  if (first.ok || !/not.?found|no such session|unknown session/i.test(first.error || '')) return first;

  const recreated = await rpcV2('session', 'create', cwd ? { sessionId, cwd } : { sessionId }, base);
  if (!recreated.ok) return first;
  log('info', 'agent', `DSH 会话 ${sessionId} 不存在，已重建后重发消息`);
  if (content.some(part => part.type === 'file')) {
    try {
      content = await promptContent(text, attachments, sessionId, base);
    } catch (error) {
      return { ok: false, error: 'DSH 附件接收失败：' + (error.message || error) };
    }
  }
  return rpcV2('session', 'prompt', { ...request, content, requestId: nextRpcId() }, base);
}

function assistantText(entry) {
  const ev = entry && entry.event ? entry.event : entry;
  if (!ev) return null;
  if (ev.type === 'assistant/chunk') {
    const chunk = ev.data && ev.data.chunk;
    if (!chunk || !chunk.text || String(chunk.type || '').includes('reasoning')) return null;
    return String(chunk.text).trim() || null;
  }
  if (ev.type !== 'assistant/message') return null;
  const data = ev.data || {};
  const msg = data.message || {};
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const parts = blocks
    .filter((b) => b && ['text', 'output_text', 'markdown'].includes(b.type) && b.text)
    .map((b) => String(b.text).trim())
    .filter(Boolean);
  return parts.length ? parts.join('\n').trim() : null;
}

function historyHasUserMessage(result) {
  if (!result || !result.ok || !result.value || !Array.isArray(result.value.events)) return false;
  return result.value.events.some((entry) => {
    const ev = entry && entry.event ? entry.event : entry;
    return !!ev && ev.type === 'user/message';
  });
}

// 从事件里挖「这一轮为什么没回复」的原因：模型报错/重试/流中断都会挂在事件里，
// 直接透给用户比干等到超时有用得多。
function failureFromEvent(ev) {
  if (!ev || !ev.data) return '';
  const d = ev.data;
  // 本轮以错误收尾（例如会话日志文件被删：ENOENT）——DSH 把原因放在 turn/end.reason.error
  if (ev.type === 'turn/end' && d.reason && d.reason.kind === 'error') {
    const message = (d.reason.error && d.reason.error.message) || d.reason.message;
    if (message) return message;
  }
  if (ev.type === 'llm/retry' && d.failure && d.failure.message) {
    return `模型调用失败，正在重试（第 ${d.retry || '?'}/${d.maxRetries || '?'} 次）：${d.failure.message}`;
  }
  if (ev.type === 'assistant/attempt' && Array.isArray(d.stream)) {
    for (const item of d.stream) {
      const reason = item && item.chunk && item.chunk.finish && item.chunk.finish.reason;
      const message = reason && reason.kind === 'error' && reason.failure && reason.failure.message;
      if (message) return `模型调用失败：${message}`;
    }
  }
  if (ev.type === 'error' && (d.message || d.error)) return `DSH 报错：${d.message || d.error}`;
  return '';
}

// Page backwards until the previous poll's cursor, then process these events
// chronologically. DSH pages by messages, not turns: a single tool-heavy turn
// can have more than one page before its final assistant message.
async function eventsAfter({ sessionId, afterSeq, base, signal }) {
  const address = { kind: 'session', sessionId };
  const cursorResult = await rpcV2('session', 'page', { address, throughSeq: Number.MAX_SAFE_INTEGER, maxMessages: 1 }, base, signal);
  const throughSeq = Number(/past cursor (-?\d+)/.exec(cursorResult.error || '')?.[1]);
  if (!Number.isSafeInteger(throughSeq)) return { ok: false, error: cursorResult.error || 'DSH 会话记录的游标不可用。' };
  if (throughSeq < afterSeq) return { ok: false, error: 'DSH 会话记录已变化，请重试。' };
  if (throughSeq === afterSeq) return { ok: true, throughSeq, events: [] };

  const pages = [];
  let beforeSeq;
  do {
    const page = await rpcV2('session', 'page', { address, throughSeq, beforeSeq, maxMessages: 8 }, base, signal);
    if (!page.ok) return page;
    const records = page.value?.records || [];
    const first = records[0]?.event?.seq;
    if (!Number.isSafeInteger(first) || (beforeSeq !== undefined && first >= beforeSeq)) {
      return { ok: false, error: 'DSH 会话记录分页失败。' };
    }
    pages.push(records.map(record => record.event).filter(event => event?.seq > afterSeq));
    beforeSeq = page.value.hasMore && first > afterSeq ? first : undefined;
  } while (beforeSeq !== undefined);
  return { ok: true, throughSeq, events: pages.reverse().flat() };
}

async function promptOwnTurn({ sessionId, text, base = DEFAULT_BASE, signal, pollMs = 400 } = {}) {
  const projection = await sessionProjections({ sessionId, base, signal });
  if (!projection.ok) return projection;
  let cursor = projection.value?.asOfSeq;
  if (!Number.isSafeInteger(cursor)) return { ok: false, error: 'DSH 会话记录的游标不可用。' };
  const requestId = nextRpcId();
  const sent = await rpcV2('session', 'prompt', { sessionId, requestId, mode: 'queue', content: [{ type: 'text', text }] }, base, signal);
  if (!sent.ok) return sent;

  let observedTurn = null;
  let ourTurn = null;
  let includesOtherInput = false;
  let candidateText = '';
  let failure = '';
  while (true) {
    const page = await eventsAfter({ sessionId, afterSeq: cursor, base, signal });
    if (!page.ok) return page;
    for (const event of page.events) {
      const data = event.data || {};
      if (event.type === 'turn/start') {
        observedTurn = data.turn;
        includesOtherInput = false;
      } else if (event.type === 'user/message' && data.source?.kind === 'user') {
        if (data.source.rpcId === requestId && Number.isSafeInteger(observedTurn)) ourTurn = observedTurn;
        else includesOtherInput = true;
      }
      if (ourTurn === null || observedTurn !== ourTurn) continue;
      const reason = failureFromEvent(event);
      if (reason) failure = reason;
      if (event.type === 'assistant/message' && data.turn === ourTurn) {
        const hasToolCalls = data.message?.content?.some(part => part.type === 'tool-call' || part.type === 'tool_call');
        candidateText = !data.interrupted && !hasToolCalls ? assistantText(event) || '' : '';
      }
      if (event.type === 'turn/end' && data.turn === ourTurn) {
        if (includesOtherInput) return { ok: false, error: '这次生成与对话中的其他消息合并，请稍后重试。' };
        if (data.reason?.kind === 'completed' && candidateText) return { ok: true, text: candidateText, sessionId };
        return { ok: false, error: failure || 'DSH 未完成这次深度回复。' };
      }
    }
    cursor = page.throughSeq;
    await delay(pollMs, undefined, { signal });
  }
}

async function promptAndWait({
  sessionId,
  text,
  attachments = [],
  cwd = PROJECT_ROOT,
  timeoutMs = 180000,
  pollMs = 600,
  base = DEFAULT_BASE,
  initialPrompt = '',
  onEvent = () => {},
  waitForTurnEnd = false,
  onPromptAccepted = () => {}
} = {}) {
  const ensured = await ensureSession({ sessionId, cwd, base });
  if (!ensured.ok) return { ok: false, error: `DSH Web 会话不可用：${ensured.error || ''}` };

  // 记录发送前最新 seq，之后只认新产生的事件。
  const before = await sessionHistory({ sessionId, base });
  let beforeSeq = -1;
  if (before.ok && before.value && Array.isArray(before.value.events)) {
    for (const entry of before.value.events) {
      const ev = entry && entry.event ? entry.event : entry;
      if (ev && typeof ev.seq === 'number' && ev.seq > beforeSeq) beforeSeq = ev.seq;
    }
  }

  // 新会话第一次发言时把「小鹈鹕人设 + 上下文」作为完整 prompt 注入；
  // 之后该 DSH Web 会话已有历史，只发送用户原话，避免重复膨胀。
  const hasUser = historyHasUserMessage(before);
  const promptText = String((initialPrompt && !hasUser ? initialPrompt : text) || '').trim();
  if (!promptText) return { ok: false, error: 'DSH Web 空消息' };

  const sent = await sessionPrompt({ sessionId, text: promptText, attachments, base, cwd });
  if (!sent.ok) {
    return { ok: false, error: sent.error || 'DSH Web prompt 发送失败' };
  }
  try { onPromptAccepted(sent); } catch {}

  const startedAt = Date.now();
  const eventMap = new Map(); // seq -> raw event object
  let candidateText = null;
  let candidateAt = 0;
  let lastEventAt = 0;
  let chunkText = '';
  let failure = '';
  while (Date.now() - startedAt < timeoutMs) {
    const h = await sessionHistory({ sessionId, base });
    if (h.ok && Array.isArray(h.value.events)) {
      let foundText = null;
      let turnEnded = false;
      for (const entry of h.value.events) {
        const ev = entry && entry.event ? entry.event : entry;
        if (!ev || typeof ev.seq !== 'number' || ev.seq <= beforeSeq || eventMap.has(ev.seq)) continue;
        eventMap.set(ev.seq, ev);
        lastEventAt = Date.now();
        if (ev.type === 'turn/end' || ev.type === 'session/error') turnEnded = true;
        const why = failureFromEvent(ev);
        if (why) failure = why;
        try { onEvent(ev); } catch {}
        if (ev.type === 'assistant/chunk') {
          const piece = assistantText(entry);
          if (piece) { chunkText += piece; candidateText = chunkText; candidateAt = Date.now(); }
        } else if (ev.type === 'assistant/message') {
          const textOut = assistantText(entry);
          if (textOut) {
            foundText = textOut;
            candidateText = textOut;
            candidateAt = Date.now();
          }
        }
      }
      if (candidateText && (turnEnded || (!waitForTurnEnd && Date.now() - Math.max(candidateAt, lastEventAt) >= 2500))) {
        const events = [...eventMap.values()].sort((a, b) => a.seq - b.seq);
        return { ok: true, text: candidateText, sessionId, mode: 'dsh-web', events };
      }
      // 这一轮已经结束却没有回复：说明模型侧失败了，立刻报错，别让用户干等
      if (turnEnded && !candidateText) {
        return { ok: false, error: failure ? `DSH 这一轮没有产出回复：${failure}` : 'DSH 这一轮没有产出回复（模型侧没有返回内容）', sessionId, failed: true };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  return { ok: false, error: 'DSH Web 回复超时', sessionId };
}

// 流式版：一边轮询 DSH Web history，一边把新事件通过 onEvent 推给调用方。
async function promptStreaming({
  sessionId,
  text,
  attachments = [],
  cwd = PROJECT_ROOT,
  timeoutMs = 180000,
  pollMs = 400,
  base = DEFAULT_BASE,
  onEvent = () => {},
  initialPrompt = ''
} = {}) {
  const ensured = await ensureSession({ sessionId, cwd, base });
  if (!ensured.ok) return { ok: false, error: `DSH Web 会话不可用：${ensured.error || ''}` };

  const before = await sessionHistory({ sessionId, base });
  let beforeSeq = -1;
  if (before.ok && before.value && Array.isArray(before.value.events)) {
    for (const entry of before.value.events) {
      const ev = entry && entry.event ? entry.event : entry;
      if (ev && typeof ev.seq === 'number' && ev.seq > beforeSeq) beforeSeq = ev.seq;
    }
  }

  const hasUser = historyHasUserMessage(before);
  const promptText = String((initialPrompt && !hasUser ? initialPrompt : text) || '').trim();
  if (!promptText) return { ok: false, error: 'DSH Web 空消息' };

  const sent = await sessionPrompt({ sessionId, text: promptText, attachments, base, cwd });
  if (!sent.ok) return { ok: false, error: sent.error || 'DSH Web prompt 发送失败' };

  const startedAt = Date.now();
  const seen = new Set();
  let candidateText = null;
  let candidateAt = 0;
  let lastEventAt = 0;
  let chunkText = '';
  let failure = '';
  while (Date.now() - startedAt < timeoutMs) {
    const h = await sessionHistory({ sessionId, base });
    if (h.ok && Array.isArray(h.value.events)) {
      let foundText = null;
      let turnEnded = false;
      for (const entry of h.value.events) {
        const ev = entry && entry.event ? entry.event : entry;
        if (!ev || typeof ev.seq !== 'number' || ev.seq <= beforeSeq || seen.has(ev.seq)) continue;
        seen.add(ev.seq);
        lastEventAt = Date.now();
        if (ev.type === 'turn/end' || ev.type === 'session/error') turnEnded = true;
        const why = failureFromEvent(ev);
        if (why) failure = why;
        try { onEvent(ev); } catch {}
        if (ev.type === 'assistant/chunk') {
          const piece = assistantText(ev);
          if (piece) { chunkText += piece; candidateText = chunkText; candidateAt = Date.now(); }
        } else if (ev.type === 'assistant/message') {
          const textOut = assistantText(ev);
          if (textOut) {
            foundText = textOut;
            candidateText = textOut;
            candidateAt = Date.now();
          }
        }
      }
      if (candidateText && Date.now() - Math.max(candidateAt, lastEventAt) >= 2500) {
        return { ok: true, text: candidateText, sessionId, mode: 'dsh-web-stream' };
      }
      if (turnEnded && !candidateText) {
        return { ok: false, error: failure ? `DSH 这一轮没有产出回复：${failure}` : 'DSH 这一轮没有产出回复（模型侧没有返回内容）', sessionId, failed: true };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  return { ok: false, error: 'DSH Web 回复超时', sessionId };
}

// 微信/任务统一入口：userId 用来派生稳定会话；cwd 默认项目工作区。
async function ask({ userId, text, cwd = PROJECT_ROOT, timeoutMs = 180000, base = DEFAULT_BASE, initialPrompt = '', waitForTurnEnd = false } = {}) {
  const sessionId = conversationSessionId(userId, cwd, 'wechat');
  return promptAndWait({ sessionId, text, cwd, timeoutMs, base, initialPrompt, waitForTurnEnd });
}

let webChild = null;

// 是否已有 DSH WebUI 在跑。注意：返回 401 也算「在线」——
// 新版 DSH 只是要鉴权，不能因此判定它没启动、再拉一个起来（会抢端口）。
async function isReachable(base = DEFAULT_BASE, timeoutMs = 1500, signal) {
  try {
    // 探测本身不要再触发「拉起 DSH」，否则会递归
    const res = await postJson(base, 'session/list', envelopeV2('session/list', {}), { timeoutMs, allowReload: false, refreshCookie: false, signal });
    if (res.status === 200 || res.status === 401 || res.status === 403) return true;
    return false;
  } catch {
    return false;
  }
}

// DSH 在这台机器上实测要 ~40 秒才真正监听（插件/鉴权门初始化很慢），所以：
//   1. 启动改成后台进行，不阻塞核心启动（微信通道、剪贴板监听先跑起来）；
//   2. 等待窗口放宽到 120 秒；
//   3. 谁先需要 DSH，谁 await ensureWebReady()，共享同一次启动。
const DSH_START_TIMEOUT_MS = 120000;
let webLaunchPromise = null;
// 供 /api/status 与日志使用的最近一次 DSH 状态（排障用：另一台机器上 DSH 起不来时能看到原因）
let webState = { ok: null, bin: '', home: '', pid: null, exitCode: null, error: '', output: '', at: '' };

function rememberWebState(patch) {
  webState = { ...webState, ...patch, at: new Date().toISOString() };
}

function dshStatus() {
  return { ...webState };
}

// DSH 子进程输出同时落一份文件：打包机器上起不来时，用户直接把 <数据目录>/dsh.log 发过来即可
function appendDshLog(text) {
  try {
    const { getPaths } = require('../lib/paths');
    const fs = require('fs');
    const file = require('path').join(getPaths().dataDir, 'dsh.log');
    fs.appendFileSync(file, text, 'utf8');
  } catch {}
}

function repairPermissionPreset(dshHome, profile = 'web') {
  const file = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  const start = text.indexOf('- id: permission');
  if (start < 0) return false;
  const next = text.indexOf('\n- id:', start + 1);
  const end = next < 0 ? text.length : next;
  const block = text.slice(start, end);
  const match = block.match(/defaultPreset:\s*["']?([A-Za-z0-9_-]+)/);
  if (!match || ['read-only', 'workspace-write', 'danger-full-access'].includes(match[1])) return false;
  const repaired = block.replace(/defaultPreset:\s*[^\r\n]+/, 'defaultPreset: workspace-write');
  try {
    fs.writeFileSync(file, text.slice(0, start) + repaired + text.slice(end), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function spawnDshWeb(base, port, { bootstrapPlugins = true } = {}) {
  const bin = findDshBin();
  // 打包分发时 Electron 壳会把 DSH_HOME 指到用户数据目录（首次运行由 DSH 自己生成 profile）。
  // 这时把「设置里的模型」写进该 home，并把 API Key 通过环境变量传给 DSH，
  // 用户装完就能直接用，不必再去 DSH 界面里配一遍。
  const dshHome = String(process.env.DSH_HOME || DEFAULT_DSH_HOME).trim();
  if (repairPermissionPreset(dshHome)) {
    log('warn', 'agent', 'DSH profile 的默认权限预设无效，已修复为 workspace-write');
  }
  // Web 会话的人设来自它的 agent preset（standard 里的 persona 行会遮蔽部署层
  // system-prompt 的 personaPrefix），所以先把「小鹈鹕 preset」写进 $DSH_HOME，
  // 再把默认 preset 指到它。生成失败就退回只打部署层——会话照常能跑，只是人设还是 DSH 自带的。
  // surface: 'web' 一并带上白标行（关掉 harness:source / app:web-surface 两段提示词）。
  const preset = ensureAgentPreset({ dshHome, dshBin: bin });
  const patch = ensureSystemPromptPatch({ dshHome, surface: 'web', defaultPreset: preset.ok ? preset.id : '' });
  const patchArgs = patch ? ['--patch', patch] : [];
  // 不能静默回退到父进程环境：否则临时目录配置失败后仍会启动，直到微信调用工具才报错。
  const env = { ...buildDshEnv(dshHome, loadConfig()), ...systemPromptEnv(), DSH_HOME: dshHome };
  log('info', 'agent', `内置 DSH 启动环境：workspace=${PROJECT_ROOT} TEMP=${env.TEMP} TMP=${env.TMP}`);
  rememberWebState({
    ok: null, bin, home: dshHome, exitCode: null, error: '', output: '',
    preset: preset.ok ? preset.id : '', presetError: preset.ok ? '' : preset.reason
  });
  log('info', 'agent', `启动 DSH：bin=${bin} DSH_HOME=${dshHome || '(默认 ~/.dsh)'} runner=${process.execPath}`);
  if (INHERITED_DSH_WEB_URL) {
    // 这一条是排障的关键线索：从 DSH 托管环境启动时，继承来的地址几乎总是宿主自己的端口
    log('warn', 'agent', `已忽略继承的 DSH_WEB_URL=${INHERITED_DSH_WEB_URL}（那是宿主 DSH 的地址，不是内置 DSH 的）；如需指定请用 XIAOTIHU_DSH_WEB_URL`);
  }
  // 出站代理决策落在日志里：以后出现「握手失败 / SSE 中断」时，第一眼就能看到当时走没走代理
  const proxyInfo = systemProxy.lastResolution();
  log('info', 'agent', `出站代理：${proxyInfo.summary}${proxyInfo.notes && proxyInfo.notes.length ? '｜' + proxyInfo.notes.join('；') : ''}`);
  if (proxyInfo.source === 'system') {
    // 系统代理开着但端口没人听（代理客户端异常退出最典型），提前告警，别等模型请求失败
    systemProxy.probeProxy(proxyInfo).then((probe) => {
      if (!probe.ok && !probe.skipped) {
        log('warn', 'agent', `系统代理 ${probe.host}:${probe.port} 连不上（${probe.error}）：代理客户端可能没启动，模型请求会失败；请启动代理客户端或关闭系统代理`);
      }
    }).catch(() => {});
  }
  log(preset.ok ? 'info' : 'warn', 'agent', preset.ok
    ? `小鹈鹕 agent preset：${path.join(dshHome, '.agent-presets', preset.id)}`
    : `agent preset 生成失败，Web 会话将退回 DSH 自带人设：${preset.reason}`);
  if (!patch) {
    log('warn', 'agent', '系统提示 overlay 写不进去（数据目录不可写？），本次不带 --patch 启动：DSH 会用自带人设，产品照常可用');
  }
  // 随包内置的 profile 插件（侧栏「插件」页里的「从插件市场安装」入口由它提供）。
  // 必须在 DSH 启动前就位：profile 的 bundle 列表在启动时读取，之后再写要等重启。
  // 失败只记日志，绝不挡住启动——最多少一个入口。
  if (bootstrapPlugins) {
    try {
      ensureBundledPlugins({
        home: dshHome,
        contentRoot: PROJECT_ROOT,
        dshBin: bin,
        profile: 'web',
        env,
        log: (level, message) => log(level, 'agent', message)
      });
    } catch (error) {
      log('warn', 'agent', `随包插件自举失败（不影响 DSH 启动）：${String((error && error.message) || error)}`);
    }
  }
  // --expose-internals：DSH 的 web profile 默认 patchReload: live，它的 HMR 插件要求这个 flag，
  //   否则 DSH 会在启动阶段直接崩（--expose-internals is required for HMR service）：全新机器上就是这样。
  // --no-open：不自动弹浏览器；stdout/stderr 保留下来，用于抓取带鉴权令牌的地址
    webChild = spawn(process.execPath, ['--expose-internals', bin, 'web', ...patchArgs, '--port', String(port), '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env
  });
  rememberWebState({ pid: webChild.pid });
  webChild.on('error', (e) => {
    const message = String((e && e.message) || e);
    rememberWebState({ ok: false, error: 'spawn 失败：' + message });
    log('error', 'agent', 'DSH 子进程启动失败：' + message);
  });
  webChild.on('exit', (code) => {
    const failed = code !== 0;
    rememberWebState({ ok: !failed, exitCode: code, ...(failed ? { error: `DSH 进程退出（code=${code}）` } : {}) });
    appendDshLog(`\n[DSH 进程退出 code=${code}]\n`);
    // 退出码 + 最后一段输出一定要落日志：打包机器上 DSH 起不来时，这是唯一的线索
    log(failed ? 'error' : 'info', 'agent', `DSH 进程退出：code=${code}${webState.output ? '｜输出：' + webState.output : ''}`);
  });
  const onOutput = (chunk) => {
    const text = String(chunk || '');
    webState.output = (webState.output + text).slice(-800);
    appendDshLog(text);
    webAuth.scanLaunchOutput(base, chunk);
  };
  webChild.stdout.setEncoding('utf8');
  webChild.stdout.on('data', onOutput);
  if (webChild.stderr) {
    webChild.stderr.setEncoding('utf8');
    webChild.stderr.on('data', onOutput);
  }
  return webChild;
}

// 每次要跟 DSH 打交道前，都把小鹈鹕设置里的模型配置刷进 DSH_HOME/settings.yaml。
// 打包版 DSH 是常驻的：用户改了「设置 → 模型服务」后核心会重启，但 DSH 不会自己重启，
// 旧版本还会一直用第一次启动时的模型（甚至是一个没配 Key 的 provider）。
// 这里发现配置真的有变化、而 DSH 是我们自己拉起来的，就重启它，保证新模型立刻生效。
function refreshDshSettings() {
  const dshHome = String(process.env.DSH_HOME || '').trim();
  if (!dshHome) return false;   // 开发模式跟随 ~/.dsh，不动用户自己的 DSH 配置
  let changed = false;
  try {
    changed = writeGeneratedDshSettings(dshHome, loadConfig()) === true;
  } catch {
    return false;
  }
  if (!changed) return false;
  if (webChild && webChild.exitCode === null) {
    log('info', 'agent', '模型配置有变化，重启 DSH 让新模型生效');
    stopWeb();
  }
  return true;
}

async function waitForWeb(base, waitMs) {
  const deadline = Date.now() + Math.max(0, waitMs);
  while (Date.now() < deadline) {
    if (webChild && webChild.exitCode !== null) {
      rememberWebState({ ok: false, error: `DSH 进程已退出（code=${webChild.exitCode}）` });
      return false;
    }
    if (await isReachable(base, 800)) {
      // 起来了就用刚抓到的令牌换一次 cookie
      await webAuth.ensureCookie({ base, force: true, signal: AbortSignal.timeout(1500) });
      rememberWebState({ ok: true, error: '' });
      return true;
    }
    // 子进程已经退出就别再等了，直接带着它的输出报错
    await new Promise((r) => setTimeout(r, 500));
  }
  rememberWebState({ ok: false, error: `等待 ${Math.round(waitMs / 1000)} 秒后仍不可达` });
  return false;
}

function unavailablePort(port) {
  return { ok: false, code: 'port-in-use', error: `DSH 端口 ${port} 已被其他进程占用，请关闭占用进程或设置 XIAOTIHU_DSH_WEB_URL 换一个端口` };
}

// A non-DSH listener may return an HTTP status that the DSH readiness probe
// doesn't recognize. Do not start the bundled runtime over that port either.
function availablePort(base, port, signal) {
  return new Promise(resolve => {
    const host = new URL(base).hostname.replace(/^\[|\]$/g, '');
    const socket = createConnection({ host, port, signal });
    socket.setTimeout(800, () => { socket.destroy(); resolve(false); });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', error => resolve(error.code === 'ECONNREFUSED'));
  });
}

// 确保 DSH WebUI 可用：已在跑就直接返回；否则拉起一次（单飞，多个调用共享）。
async function ensureWebReady({ port = DEFAULT_PORT, base = DEFAULT_BASE, waitMs = DSH_START_TIMEOUT_MS, signal, refreshSettings = true } = {}) {
  signal?.throwIfAborted();
  if (refreshSettings) refreshDshSettings();
  const reachable = await isReachable(base, 1200, signal);
  signal?.throwIfAborted();
  const ownsRunningChild = () => webChild?.exitCode === null && !webChild.killed;
  if (reachable) return ownsRunningChild() ? { ok: true, started: false } : unavailablePort(port);
  if (!refreshSettings && !webLaunchPromise && !ownsRunningChild()) {
    const available = await availablePort(base, port, signal);
    signal?.throwIfAborted();
    if (!available && !webLaunchPromise && !ownsRunningChild()) return unavailablePort(port);
  }
  if (!webLaunchPromise) {
    try {
      // The app's normal launch repairs the plugin registry. Request-time
      // recovery cannot run the synchronous dependency installer.
      if (!ownsRunningChild()) spawnDshWeb(base, port, { bootstrapPlugins: refreshSettings });
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
    const startup = waitForWeb(base, DSH_START_TIMEOUT_MS);
    webLaunchPromise = startup;
    const clear = () => { if (webLaunchPromise === startup) webLaunchPromise = null; };
    startup.then(clear, clear);
  }
  const timer = new AbortController();
  const waitSignal = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
  let started;
  try {
    started = await Promise.race([webLaunchPromise, delay(Math.max(0, waitMs), false, { signal: waitSignal })]);
  } finally {
    timer.abort();
  }
  if (started) return { ok: true, started: true };
  // 还没起来：保留后台启动，让调用方先失败，稍后再试
  if (/EADDRINUSE|address already in use/i.test(webState.output)) return unavailablePort(port);
  const detail = webState.error || webState.output || '';
  return {
    ok: false,
    pending: true,
    error: `DSH WebUI 启动中（已等待 ${Math.round(waitMs / 1000)} 秒，可稍后重试）${detail ? '｜' + detail : ''}`
  };
}

// 兼容旧调用方（core/index.js 启动时调用）：后台拉起，不长时间阻塞；带 waitMs 时才等。
async function launchWeb({ port = DEFAULT_PORT, base = DEFAULT_BASE, waitMs = 5000 } = {}) {
  const result = await ensureWebReady({ port, base, waitMs });
  return result.ok ? { ok: true, started: result.started, pid: webChild ? webChild.pid : null } : result;
}

function stopWeb() {
  if (webChild) {
    try { webChild.kill(); } catch {}
    webChild = null;
  }
}


module.exports = {
  initializeDefaultWorkspace,
  ensureNamedSession,
  renameSession,
  promptOwnTurn,
  sessionPrompt,
  promptAndWait,
  promptStreaming,
  ask,
  conversationSessionId,
  launchWeb,
  stopWeb,
  dshStatus,
  PROJECT_ROOT,
  DEFAULT_BASE
};
