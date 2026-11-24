// 小鹈鹕 — 内置 DSH 自检 + 手工启动（排障用，前台运行，Ctrl+C 结束）
//
// 什么时候用它：微信/看板发起对话报 "fetch failed"、浏览器打开 http://127.0.0.1:3080 没反应，
// 说明 DSH 后端没起来。本脚本先在窗口里做一轮自检（安装目录、内置 DSH、安装路径、数据目录可否写、
// DSH profile、3080 端口），修掉已知的启动阻塞点，然后在前台启动 DSH 并打印日志，
// 日志同时追加到 <数据目录>\dsh.log。启动成功后会顺手把 WebUI 鉴权 cookie 存好，
// 小鹈鹕（看板/微信）在这个窗口开着的时候可以直接用。
//
// 安装包里的入口是同目录的 start-dsh.cmd（纯 ASCII 壳，双击即可）。
// 优先复用核心自己的启动逻辑（core/agent/dsh-web-client），这样模型配置、DSH_HOME、鉴权
// 都和应用内启动一致；万一安装目录里的核心是旧版本，退回到脚本自己拉起 `dsh web`。
//
// 已知坑（本脚本会自动修）：DSH 的 web profile 默认 patchReload: live，
// 而 live 需要 Node 的 --expose-internals；打包版用 Electron 当 Node 启动时没带这个 flag，
// 于是全新机器上 DSH 一启动就崩（--expose-internals is required for HMR service），3080 自然打不开。
'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { API_KEY_ENV, settingsRoute, mergePiSettings } = require(fs.existsSync(path.join(__dirname, 'core/agent/dsh-provider.js')) ? './core/agent/dsh-provider' : '../core/agent/dsh-provider');
// 系统代理 → DSH 认得的环境变量（DSH 自己不读 Windows 系统代理）
const systemProxy = require(fs.existsSync(path.join(__dirname, 'core/net/system-proxy.js')) ? './core/net/system-proxy' : '../core/net/system-proxy');

// content 目录：由 start-dsh.cmd 通过 XIAOTIHU_CONTENT_DIR 指过来（脚本被放在别处时），
// 否则脚本可能在 <安装目录>\resources\content 下，也可能在仓库的 scripts\ 下。
function findContent() {
  const candidates = [__dirname, path.resolve(__dirname, '..')];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'vendor', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))) return dir;
  }
  return candidates[0];
}

const CONTENT = process.env.XIAOTIHU_CONTENT_DIR || findContent();
const PORT = Number(process.env.XIAOTIHU_DSH_PORT || 18792) || 18792;
const BASE = `http://127.0.0.1:${PORT}`;
const BUNDLED_DSH = path.join(CONTENT, 'vendor', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const WAIT_MS = 180000;

// —— 环境准备：与 app/main.js 的打包分支保持一致 ——
// 抽成函数是为了本文件可以被 require（测试用）：require 时不再顺手建目录、改 process.env。
let dataDir = '';
let dshHome = '';
let logFile = '';

function prepareEnvironment() {
  // 核心默认只认 3080（base URL 由 DSH_WEB_URL 决定），这里先对齐，改端口调试时也不会错位
  if (!process.env.DSH_WEB_URL) process.env.DSH_WEB_URL = BASE;
  if (!process.env.XIAOTIHU_DATA_DIR) {
    const appData = process.env.APPDATA || '';
    if (appData) process.env.XIAOTIHU_DATA_DIR = path.join(appData, 'xiaotihu');
  }
  dataDir = process.env.XIAOTIHU_DATA_DIR || '';
  if (dataDir) {
    try { fs.mkdirSync(dataDir, { recursive: true }); } catch {}
  }
  dshHome = process.env.DSH_HOME || (dataDir ? path.join(dataDir, 'dsh-home') : '');
  if (dshHome) {
    process.env.DSH_HOME = dshHome;
    try { fs.mkdirSync(dshHome, { recursive: true }); } catch {}
  }
  if (!process.env.XIAOTIHU_DSH_BIN && fs.existsSync(BUNDLED_DSH)) process.env.XIAOTIHU_DSH_BIN = BUNDLED_DSH;
  logFile = dataDir ? path.join(dataDir, 'dsh.log') : '';
}

const ownState = { pid: null, exitCode: null, output: '' };
let ownChild = null;
let ownToken = '';
let coreUsable = false;
let launchedByCore = false;
let dshWeb = null;

// 窗口里打印的同时落一份日志：用户把 dsh.log 发过来就能定位
function say(line) {
  const text = String(line);
  console.log(text);
  if (!logFile) return;
  try { fs.appendFileSync(logFile, text + '\n', 'utf8'); } catch {}
}

function tryRequire(...rel) {
  try { return require(path.join(CONTENT, ...rel)); } catch { return null; }
}

function dshBin() {
  const client = tryRequire('core', 'agent', 'dsh-client');
  if (client && typeof client.findDshBin === 'function') {
    try { return client.findDshBin(); } catch { /* 继续用随包那份 */ }
  }
  if (process.env.XIAOTIHU_DSH_BIN && fs.existsSync(process.env.XIAOTIHU_DSH_BIN)) return process.env.XIAOTIHU_DSH_BIN;
  return fs.existsSync(BUNDLED_DSH) ? BUNDLED_DSH : '';
}

function maskKey(key) {
  const k = String(key || '');
  return k.length <= 8 ? '***' : `${k.slice(0, 4)}***${k.slice(-4)}`;
}

function readAppConfig() {
  if (!dataDir) return null;
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')); } catch { return null; }
}

// 与小鹈鹕核心（core/agent/dsh-client.js 的 effectiveEngineProvider）同一套规则：
// 优先用设置里选中的 provider；它没配 Key 就退到任一配好的；模型/地址/Key 必须成套。
function modelFromConfig(config) {
  const engine = (config && config.engine) || {};
  const providers = engine.providers || {};
  const read = (name) => {
    const p = providers[name];
    if (!p) return null;
    const model = String(p.model || '').trim();
    const baseUrl = String(p.baseUrl || '').trim();
    const apiKey = String(p.apiKey || '').trim();
    if (!model || !baseUrl) return null;
    // entry 是这条 provider 的原始设置，能力开关也从这里读（见 modelFacts）
    return { name, model, baseUrl, apiKey, entry: p };
  };
  // 选中的 provider：Ollama 本地服务不需要 Key，显式选中就算可用
  const selected = read(engine.provider);
  if (selected && (selected.apiKey || selected.name === 'ollama')) return selected;
  // 回退只认真的填了 Key 的（否则会退到没配过的本地 Ollama）
  for (const name of ['deepseek', ...Object.keys(providers).filter((n) => n !== 'deepseek')]) {
    const hit = read(name);
    if (hit && hit.apiKey) return hit;
  }
  return null;
}

// 与 core/agent/dsh-client.js 的 writeGeneratedDshSettings 保持一致：
// DSH 靠 DSH_HOME/settings.yaml 里的这段知道该用哪个模型与 baseURL。
// 返回 'updated'（内容有变化，DSH 会热加载）/ 'same' / 'error'。
const PROVIDER_LABELS = { deepseek: 'DeepSeek', siliconflow: 'SiliconFlow', openai: 'OpenAI', ollama: 'Ollama', custom: 'Custom' };

// 与 core/agent/dsh-client.js 的 routeModelFacts 保持一致：显式列出 models 会整份替换
// DSH 内置目录，能力声明要由我们补回来，但只能给上游真的支持的路线补——声明错了，
// 图片和新版 system prompt 会被直接发到不支持它的上游、由上游报错。
// 判定顺序：engine.providers.<名称> 的显式布尔 > 已知模型表 > 纯文本（安全默认）。
const KNOWN_MODEL_FACTS = {
  'deepseek-flash': { image: true, inHistorySystemPrompt: true },
  'deepseek-v4-flash-vision-exp': { image: true, inHistorySystemPrompt: false }
};

function modelFacts(model) {
  const known = (model && model.name === 'deepseek' && KNOWN_MODEL_FACTS[model.model])
    || { image: false, inHistorySystemPrompt: false };
  const entry = (model && model.entry) || {};
  const pick = (key, fallback) => (typeof entry[key] === 'boolean' ? entry[key] : fallback);
  return {
    image: pick('imageInput', known.image),
    inHistorySystemPrompt: pick('inHistorySystemPrompt', known.inHistorySystemPrompt)
  };
}

// 与核心一致：没有成套配置时写回 DSH 自带默认模型，绝不留一份自相矛盾的旧配置
const SETTINGS_MARKER = '# generated by TinyPelican (core/agent/dsh-client.js): model comes from Settings → 模型服务';
const FALLBACK_SETTINGS_LINES = [
  SETTINGS_MARKER,
  'agent-default-model:',
  '  provider: deepseek-official',
  '  model: "deepseek-flash"'
];

// 我们拥有、每次重写的顶层键；其余顶层键（DSH 自己写的 permission、llm-pi-ai、
// ui-onboarding……）必须原样保留 —— 以前这里整份覆盖，等于把用户确认过的内测声明、
// 权限预设全抹掉，下次打开又弹一遍。逻辑与 core/agent/dsh-client.js 一致。
const OWNED_SETTINGS_KEYS = new Set(['agent-default-model', 'llm-deepseek']);

function preservedSettingsBlocks(file) {
  if (!fs.existsSync(file)) return [];
  const blocks = [];
  let current = null;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith(SETTINGS_MARKER)) continue;
    const top = /^([A-Za-z0-9_.-]+):/.exec(line);
    if (top) {
      current = { key: top[1], lines: [line] };
      blocks.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }
  return blocks
    .filter((block) => !OWNED_SETTINGS_KEYS.has(block.key))
    .map((block) => ({ key: block.key, text: block.lines.join('\n').replace(/\s+$/, '') }))
    .filter((block) => block.text !== '');
}

// agent-default-model 是我们拥有的键，但 DSH 自己也往里写（dsh-agent-default-model
// 插件存用户选的推理等级 reasoningEffort）。整块重写会把这一项抹掉，所以把该键下
// 不属于我们的子键按原文接回来。
function preservedSubKeys(file, key, ownedSubKeys) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((raw) => raw.replace(/\r$/, ''));
  const start = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (start < 0) return [];
  const kept = [];
  for (const line of lines.slice(start + 1)) {
    if (/^[A-Za-z0-9_.-]+:/.test(line)) break;   // 到了下一个顶层键
    if (!line.trim()) continue;
    if (ownedSubKeys.some((sub) => line.startsWith(`  ${sub}:`))) continue;
    kept.push(line);
  }
  return kept;
}

function writeDshSettings(home, model) {
  if (!home) return 'same';
  const file = path.join(home, 'settings.yaml');
  const quote = (value) => JSON.stringify(String(value));
  const usable = !!(model && model.model && model.baseUrl);
  const label = usable ? (PROVIDER_LABELS[model.name] || model.name) : '';
  const facts = modelFacts(usable ? model : null);
  const route = usable ? settingsRoute(model, facts, label) : null;
  const lines = usable
    ? [
      SETTINGS_MARKER,
      'agent-default-model:',
      `  provider: ${route.provider}`,
      `  model: ${quote(model.model)}`,
      // DSH 写进来的推理等级等子键原样保留
      ...preservedSubKeys(file, 'agent-default-model', ['provider', 'model']),
      ...route.lines
    ]
    : FALLBACK_SETTINGS_LINES.slice();
  for (const block of mergePiSettings(lines, preservedSettingsBlocks(file))) lines.push('', block.text);
  try {
    fs.mkdirSync(home, { recursive: true });
    const next = lines.join('\n') + '\n';
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === next) return 'same';
    fs.writeFileSync(file, next, 'utf8');
    return 'updated';
  } catch {
    return 'error';
  }
}

// 下面三段是 DSH 自己 initProfile 会写的文件（内容与 @deepseek-ai/dsh-app-boot 里的一字不差），
// 区别只有一处：web profile 的 patchReload 从 live 改成 startup。
// DSH 的 initProfile 只在 package.json 缺失时才动手，所以先建好就等于永久生效。
const PROFILE_PATCH_TEMPLATE = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`;
const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`;
const WEB_PROFILE_MANIFEST = {
  name: 'dsh-profile-web',
  private: true,
  dependencies: {},
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'], patchReload: 'startup' } }
};

// DSH 的 web profile 模板把 patchReload 设成 live，而 live 需要 Node 的 --expose-internals。
// 老版本核心拉起 DSH 时不带这个 flag，于是全新机器上 DSH 一启动就崩，3080 永远打不开。
// 这里把 profile 降到 startup（一次修好），之后连老版本核心也能正常拉起 DSH。
// 已经带上这个 flag 的新版本核心不用管（live reload 保留）。
function prepareWebProfile(home) {
  if (!home) return '跳过（没有 DSH_HOME）';
  try {
    const core = fs.readFileSync(path.join(CONTENT, 'core', 'agent', 'dsh-web-client.js'), 'utf8');
    if (core.includes('--expose-internals')) return '正常（核心自带 --expose-internals，live reload 可用）';
  } catch { /* 读不到核心源码就按需要修 */ }
  const dir = path.join(home, 'profiles', 'web');
  const manifest = path.join(dir, 'package.json');
  const notes = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(manifest)) {
      fs.writeFileSync(manifest, JSON.stringify(WEB_PROFILE_MANIFEST, null, 2) + '\n');
      notes.push('已按 DSH 模板创建（patchReload=startup）');
    } else {
      const raw = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      const profile = raw && raw.dsh && raw.dsh.profile;
      if (profile && profile.patchReload === 'live') {
        profile.patchReload = 'startup';
        fs.writeFileSync(manifest, JSON.stringify(raw, null, 2) + '\n');
        notes.push('已修：patchReload live → startup');
      }
    }
    // initProfile 的另外两个文件：只在缺失时补，不覆盖
    const patchPath = path.join(dir, 'cordis.patch.yml');
    if (!fs.existsSync(patchPath)) {
      fs.writeFileSync(patchPath, PROFILE_PATCH_TEMPLATE);
      notes.push('补上缺失的 cordis.patch.yml');
    }
    const workspacePath = path.join(dir, 'pnpm-workspace.yaml');
    if (!fs.existsSync(workspacePath)) {
      fs.writeFileSync(workspacePath, PROFILE_PNPM_WORKSPACE);
      notes.push('补上缺失的 pnpm-workspace.yaml');
    }
    return notes.length ? notes.join('；') : '正常';
  } catch (e) {
    return '读取失败：' + String((e && e.message) || e);
  }
}

function portListening(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (value) => {
      socket.removeAllListeners();
      try { socket.destroy(); } catch {}
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function writeTest(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// 拿启动日志里的 ?token= 换长期 cookie，落盘到 <数据目录>\dsh-web-auth.json，
// 让小鹈鹕的看板/微信也能连上这个手工启动的 DSH（否则会 401 unauthorized）。
async function saveWebCookie(token) {
  if (!dataDir || !token) return false;
  const file = path.join(dataDir, 'dsh-web-auth.json');
  try {
    const res = await fetch(`${BASE}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
    const headers = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
    let cookie = '';
    for (const value of headers) {
      const pair = String(value || '').split(';')[0];
      if (pair.startsWith('dsh-auth-')) { cookie = pair; break; }
    }
    if (!cookie) return false;
    let all = {};
    try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    all[BASE] = { cookie, savedAt: new Date().toISOString() };
    fs.writeFileSync(file, JSON.stringify(all), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

// 已经缓存过 cookie（同一 BASE）就不用再警告 401 了
function hasCachedCookie() {
  if (!dataDir) return false;
  try {
    const all = JSON.parse(fs.readFileSync(path.join(dataDir, 'dsh-web-auth.json'), 'utf8'));
    return !!(all && all[BASE] && all[BASE].cookie);
  } catch {
    return false;
  }
}

// 核心不可用时：脚本自己拉起 `dsh web`（带上 --expose-internals，live reload 也不怕）
function ownLaunch(bin) {
  // 代理跟随系统：DSH 只认 http_proxy/https_proxy，不读 Windows 系统代理；这里翻译好再传下去
  const childEnv = { ...process.env };
  let proxySummary = '';
  try {
    proxySummary = systemProxy.applyToEnv(childEnv).summary;
  } catch {}
  if (proxySummary) say('出站代理：' + proxySummary);
  // dsh 的插件安装（dsh plugin ...）会把参数转发给 PATH 上的 pnpm；pnpm 随安装包放在
  // content/vendor/node_modules/.bin 里。和核心启动时保持一致，手工启动也找得到它。
  try {
    const vendorBin = path.join(CONTENT, 'vendor', 'node_modules', '.bin');
    if (fs.existsSync(vendorBin)) {
      const key = Object.keys(childEnv).find((name) => name.toLowerCase() === 'path') || 'PATH';
      const parts = String(childEnv[key] || '').split(path.delimiter).filter(Boolean);
      const normalize = (value) => { try { return path.resolve(value).toLowerCase(); } catch { return String(value).toLowerCase(); } };
      if (!parts.some((part) => normalize(part) === normalize(vendorBin))) parts.unshift(vendorBin);
      childEnv[key] = parts.join(path.delimiter);
    }
  } catch {}
  // 和核心启动时同一套随包插件自举：入口插件随包复制进 profile，市场本体
  // （dshmarket）由 DSH 自己的 `dsh plugin add` 从 npm 安装。否则手工启动时
  // 会看到「dsh-market (dshmarket): Cannot find package 'dshmarket'」。
  try {
    const bundled = fs.existsSync(path.join(CONTENT, 'core', 'agent', 'dsh-bundled-plugins.js'))
      ? require(path.join(CONTENT, 'core', 'agent', 'dsh-bundled-plugins.js'))
      : require('../core/agent/dsh-bundled-plugins');
    const result = bundled.ensureBundledPlugins({
      home: dshHome || process.env.DSH_HOME || '',
      contentRoot: CONTENT,
      dshBin: bin,
      profile: 'web',
      env: childEnv,
      log: (level, message) => say(message)
    });
    for (const line of result.errors) say('随包插件：' + line);
  } catch (error) {
    say('随包插件自举失败（不影响启动）：' + String((error && error.message) || error));
  }
  ownChild = spawn(process.execPath, ['--expose-internals', bin, 'web', '--port', String(PORT), '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: childEnv,
    windowsHide: true
  });
  ownState.pid = ownChild.pid;
  let token = '';
  const onData = (chunk) => {
    const text = String(chunk || '');
    process.stdout.write(text);
    ownState.output = (ownState.output + text).slice(-800);
    if (logFile) { try { fs.appendFileSync(logFile, text, 'utf8'); } catch {} }
    const m = text.match(/\?token=([A-Za-z0-9_-]{8,})/);
    if (m && !token) {
      token = m[1];
      ownToken = token;
    }
  };
  ownChild.stdout.setEncoding('utf8');
  ownChild.stdout.on('data', onData);
  if (ownChild.stderr) {
    ownChild.stderr.setEncoding('utf8');
    ownChild.stderr.on('data', onData);
  }
  ownChild.on('exit', (code) => { ownState.exitCode = code; });
  ownChild.on('error', (e) => { ownState.exitCode = -1; say('spawn 失败：' + String((e && e.message) || e)); });

  return new Promise((resolve) => {
    const deadline = Date.now() + WAIT_MS;
    const tick = setInterval(async () => {
      if (await portListening(PORT, 500)) {
        clearInterval(tick);
        // DSH 先监听端口、后打印带 token 的地址，这里等一小会儿别抢跑
        const deadline2 = Date.now() + 10000;
        while (!token && Date.now() < deadline2) await new Promise((r) => setTimeout(r, 200));
        const cookie = await saveWebCookie(token);
        resolve({ ok: true, started: true, pid: ownChild.pid, cookie });
        return;
      }
      if (ownState.exitCode !== null) {
        clearInterval(tick);
        resolve({ ok: false, error: `DSH 进程退出（code=${ownState.exitCode}）` });
        return;
      }
      if (Date.now() > deadline) {
        clearInterval(tick);
        resolve({ ok: false, error: `等待 ${Math.round(WAIT_MS / 1000)} 秒后 ${PORT} 端口仍不可达` });
      }
    }, 500);
  });
}

function stopDsh() {
  try {
    if (launchedByCore && typeof dshWeb.stopWeb === 'function') dshWeb.stopWeb();
    else if (ownChild) ownChild.kill();
  } catch {}
}

// 只有「启动确实交给了核心」时它的状态才有意义；
// 安装目录里的核心还可能是老版本（没有 dshStatus），所以拿不到就靠端口探活
function coreStatus() {
  if (launchedByCore && coreUsable && typeof dshWeb.dshStatus === 'function') {
    try { return dshWeb.dshStatus(); } catch {}
  }
  return null;
}

function keepAlive() {
  // DSH 死了就退出，别留一个看起来还活着的窗口
  let missed = 0;
  setInterval(async () => {
    const status = coreStatus();
    const state = status || ownState;
    if (state.exitCode !== null && state.exitCode !== undefined) {
      say('');
      say(`[DSH 已退出] code=${state.exitCode}${state.error ? '｜' + state.error : ''}`);
      process.exit(state.exitCode === 0 ? 0 : 1);
      return;
    }
    if (status) return;                    // 核心能给出状态，就以它为准
    // 拿不到状态（老版本核心）时用端口探活，连续两次探不到才算退出
    if (await portListening(PORT, 800)) { missed = 0; return; }
    missed += 1;
    if (missed >= 2) {
      say('');
      say('[DSH 已退出] 端口不再监听（安装目录里的核心是旧版本，没有状态接口）。上面的输出就是原因。');
      process.exit(1);
    }
  }, 3000);
}

async function main() {
  dshWeb = tryRequire('core', 'agent', 'dsh-web-client');
  coreUsable = !!(dshWeb && typeof dshWeb.launchWeb === 'function');

  say('');
  say('小鹈鹕：内置 DSH 自检 + 手工启动');
  say(`  时间        = ${new Date().toLocaleString()}`);
  say(`  运行器      = ${process.execPath}（Node ${process.version}）`);
  say(`  安装目录    = ${CONTENT}`);
  say(`  数据目录    = ${dataDir || '(未设置：按开发模式使用项目目录)'}`);
  say(`  DSH_HOME    = ${dshHome || '(未设置：DSH 会用默认 ~/.dsh)'}`);
  say(`  日志        = ${logFile || '(未设置)'}`);

  const bin = dshBin();
  say(`  DSH 入口    = ${bin || '(没找到)'}`);
  if (!bin) {
    say('');
    say('[x] 找不到 DSH。安装目录可能被安全软件清理过，重装一次小鹈鹕即可。');
    process.exitCode = 1;
    return;
  }

  const model = modelFromConfig(readAppConfig());
  if (model) {
    say(`  模型        = ${model.model}（provider: ${model.name}）`);
    say(`  API Key     = ${model.apiKey ? `已配置（${maskKey(model.apiKey)}）` : '不需要（本地 Ollama）'}`);
  } else {
    say('  模型        = (没有可用的 provider —— 打开小鹈鹕「设置 → 模型服务」填模型、地址和 Key)');
    say('  API Key     = (未配置)');
    say('[!] 配置里没有任何「模型 + 地址 + Key」都齐全的 provider，DSH 只能用它自带的默认模型；');
    say('    这种情况下在 DSH 里发消息通常会报「API 密钥无效」。');
  }

  if (CONTENT.length > 120) {
    say(`[!] 安装路径偏长（${CONTENT.length} 个字符），DSH 可能撞上 Windows 路径长度限制，建议装到更短的路径。`);
  }
  if (/[^\u0000-\u007F]/.test(CONTENT)) {
    say('[!] 安装路径里有中文/非 ASCII 字符，DSH 偶发启动失败，建议装到纯英文路径（例如 D:\\TinyPelican）。');
  }

  if (dshHome) {
    const probe = writeTest(dshHome);
    say(`  DSH_HOME 可写 = ${probe.ok ? '是' : '否｜' + probe.error}`);
    if (!probe.ok) {
      say('[x] DSH_HOME 写不进去，DSH 一定起不来：检查杀软的「受控文件夹访问」，或以当前用户身份重新安装。');
      process.exitCode = 1;
      return;
    }
    say(`  web profile = ${prepareWebProfile(dshHome)}`);
  }

  // 先把最新模型配置写进 DSH_HOME：DSH 会监听 settings.yaml 热加载，
  // 所以就算 DSH 已经在跑，改了设置后重跑本脚本也能生效。
  if (dshHome) {
    const written = writeDshSettings(dshHome, model);
    const text = written === 'updated'
      ? (model ? '已更新（DSH 会热加载）' : '已重置为 DSH 默认模型（设置里还没有成套配置）')
      : ({ same: '无变化', error: '写入失败（检查 DSH_HOME 权限）' }[written] || written);
    say(`  写入 DSH 模型配置 = ${text}`);
  }

  const busy = await portListening(PORT);
  say(`  ${PORT} 端口   = ${busy ? '已被监听' : '空闲'}`);
  if (busy) {
    say('');
    say(`[ok] ${PORT} 上已经有程序在监听（正常情况下就是 DSH），不用再启动一个。`);
    say(`    判断方法：浏览器打开 ${BASE}/ ，能出现 DSH 界面就说明它在跑。`);
    say(`    如果它其实不是 DSH，请先关掉占用 ${PORT} 的程序，再运行本脚本。`);
    say('    模型刚改过的话：如果 DSH 界面里还是旧模型，关掉那个 DSH 窗口再运行一次本脚本即可。');
    return;
  }

  // 以设置里的 Key 为准，覆盖环境里可能残留的旧 DEEPSEEK_API_KEY
  if (model && model.apiKey) process.env.DEEPSEEK_API_KEY = model.apiKey;
  if (model) process.env[API_KEY_ENV] = model.apiKey || 'ollama';

  // 要不要把启动交给核心？只有当「核心自己写的模型配置」和我们想要的一致时才敢交给它：
  // 老版本核心按 config.engine.provider 写 settings.yaml（不看有没有 Key），
  // 所以「选中 siliconflow 但只有 deepseek 填了 Key」这种情况下，交给它就会被覆盖回 Qwen + siliconflow，
  // 然后 DSH 拿 DeepSeek 的 Key 去请求 → API 密钥无效。这种情况脚本自己拉起。
  const config = readAppConfig() || {};
  const selected = config.engine && config.engine.provider;
  const coreSettingsMatch = !!model && selected === model.name;
  const useCore = coreUsable && coreSettingsMatch;
  launchedByCore = useCore;
  say(`  启动方式    = ${useCore ? '核心逻辑（模型配置/Key/鉴权一并交给 DSH）' : '脚本直接拉起 dsh web（脚本自己写模型配置、Key 和鉴权 cookie）'}`);
  if (coreUsable && !coreSettingsMatch) {
    say(`[i] 设置里选中「${selected || '未选择'}」，实际可用的 provider 是「${model ? model.name : '无'}」：`);
    say('    交给核心启动会被它按旧逻辑覆盖模型配置，所以本次由脚本自己拉起 DSH。');
  }

  say('');
  say('=== 启动内置 DSH（首次会在 DSH_HOME 下建 profile，可能要几十秒）===');
  const result = useCore
    ? await dshWeb.launchWeb({ port: PORT, base: BASE, waitMs: WAIT_MS })
    : await ownLaunch(bin);

  if (coreUsable) {
    const status = coreStatus();
    if (status && status.output) {
      say('--- DSH 输出 ---');
      say(String(status.output).trim());
      say('--- 输出结束 ---');
    }
  }

  if (!result.ok) {
    say('');
    say(`[x] DSH 没起来：${result.error || '未知原因'}`);
    if (logFile) say(`    日志：${logFile}`);
    process.exitCode = 1;
    return;
  }

  say('');
  if (result.started) {
    say('[ok] DSH 已启动');
    say(`    浏览器：${BASE}/`);
    if (result.cookie === false && !hasCachedCookie()) {
      say('[!] 没能自动保存 WebUI 鉴权 cookie：小鹈鹕若报 401，请把 DSH 启动日志里的 ?token=... 填到 config.json 的 agent.dsh.webToken');
    }
    say('    现在小鹈鹕（看板 / 微信）可以直接用了。');
    say('    这个窗口就是 DSH 本体，别关它；按 Ctrl+C 结束。');
    keepAlive();
  } else {
    say('[ok] DSH 本来就在跑，不需要再启动一个。');
    say('    这个窗口可以直接关掉；如果小鹈鹕还是报 fetch failed，请把 dsh.log 发给我。');
  }
}

// 只有被直接运行时才走启动流程；被 require（测试）时只导出纯函数。
if (require.main === module) {
  prepareEnvironment();
  process.on('SIGINT', () => {
    say('');
    say('收到 Ctrl+C，停止 DSH……');
    stopDsh();
    process.exit(0);
  });

  main().catch((e) => {
    say('');
    say('[x] 启动 DSH 出错：' + String((e && e.stack) || e));
    process.exitCode = 1;
  });
}

module.exports = { writeDshSettings, preservedSettingsBlocks, preservedSubKeys, modelFromConfig, modelFacts, prepareEnvironment };
