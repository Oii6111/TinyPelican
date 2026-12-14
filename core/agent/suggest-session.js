// 回复建议的「深度思考」会话
// 每个联系人一个稳定的 DSH 会话，工作目录就是该联系人的教练工作区：
//  - 首轮注入一次长期规则（视角、时间、输出格式），之后只追加新聊天；
//  - 会话历史天然带着上几次给过的建议，换一批/续写不会前后矛盾；
//  - 前缀稳定，provider 侧的上下文缓存能命中。
// 会话不可用（DSH 没起来、超时、输出解析失败）时由调用方回退直连模型。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getPaths } = require('../lib/paths');
const { log } = require('../lib/log');
const { extractJsonArray } = require('../engine/extract');
const { formatHistory, clockLine, stampLabel, ageLabel } = require('../engine/prompts/reply-suggestions');
const { contactKey, prepareContact } = require('./coach-workspaces');
const web = require('./dsh-web-client');

// 工作区里的 chat-history.jsonl 是全量历史快照，重建一次要遍历所有分页；
// 六小时内直接复用，别每次生成建议都重写一遍。
const WORKSPACE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 120000;

const queues = new Map(); // contact -> tail Promise（同一联系人串行）

function workspaceDir(contact) {
  return path.join(getPaths().dataDir, 'coach-workspaces', contactKey(contact));
}

function contextFile(dir) {
  return path.join(dir, 'contact-context.json');
}

function ensureWorkspace(contact) {
  const dir = workspaceDir(contact);
  try {
    const stat = fs.statSync(contextFile(dir));
    if (Date.now() - stat.mtimeMs < WORKSPACE_TTL_MS) return dir;
  } catch {}
  try {
    const chatDb = require('../memory/chat-db');
    const relationships = require('../memory/stores/romance-relationships');
    const prepared = prepareContact(contact, { chatDb, relationships, dataDir: getPaths().dataDir });
    if (prepared && prepared.path) return prepared.path;
  } catch (error) {
    log('warn', 'reply', '准备联系人工作区失败：' + String((error && error.message) || error));
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sessionIdFor(contact, dir) {
  return web.conversationSessionId(`reply-suggest:${contact}`, dir, 'suggest');
}

// 首轮注入：长期规则只写一次，后续不再重复
function instructionText(ctx) {
  const self = (Array.isArray(ctx.selfNicknames) ? ctx.selfNicknames : []).map((n) => String(n || '').trim()).filter(Boolean).join('、');
  return [
    '你是小鹈鹕的「回复建议」专用助手。这个会话只服务一位联系人，用户本人会不断把新复制的微信聊天发给你。',
    `联系人：${ctx.contact || '（未命名）'}${ctx.remark ? `（备注：${ctx.remark}）` : ''}；用户自己的微信昵称：${self || '（未配置）'}。`,
    '长期规则（后续消息只给新聊天，不再重复这些规则）：',
    '1. 建议的发送者是用户本人，联系人只是对方。严禁替联系人说话，也不要把对方说的话写成用户的话。',
    '2. 每条聊天前面都有方括号时间。先判断隔了多久再下笔：隔得久就用自然的方式承接时间差，不要写成像刚看到一样。',
    '3. 最近一条若是用户自己发的，就写用户接着往下说的话；若是对方发的，才是回复。',
    '4. 成品必须能直接复制发送：不要「建议」「你可以说」这类提示语，不要 Markdown，不要解释。',
    '5. 只输出 JSON 数组，不要任何其他文字。默认不要调用工具；确实需要核对更早的聊天时，才用工作区里的 chat-history.cjs 查一次。',
    '输出格式：',
    '[{"tone":"自然","messages":["第一条","第二条"]}]'
  ].join('\n');
}

function compactProfile(profile = {}) {
  const lines = [];
  for (const [key, value] of Object.entries(profile || {})) {
    const text = value && typeof value === 'object'
      ? Object.entries(value).map(([k, v]) => `${k}：${v}`).join('；')
      : String(value || '').trim();
    if (text && text !== '未知') lines.push(`${key}：${text}`);
  }
  return lines.slice(0, 20).join('\n') || '（无）';
}

// 每轮只给「本次新内容」：当前时间、画像、最近聊天、锚点、用户补充、不要重复
function turnText(ctx, { userHint = '', planCount = 3, maxMessagesPerPlan = 3, maxMessageChars = 40 } = {}) {
  const now = ctx.now || Date.now();
  const selfNames = (Array.isArray(ctx.selfNicknames) ? ctx.selfNicknames : [])
    .map((n) => String(n || '').trim()).filter(Boolean);
  const historyText = formatHistory(ctx.history, { max: 24, selfNames, contactNames: [ctx.contact, ctx.remark], now });
  const latest = ctx.latestMessage || {};
  const latestStamp = latest.timestamp
    ? `，发送于 ${stampLabel(latest.timestamp, now)}（${ageLabel(latest.timestamp, now)}）`
    : '';
  const latestRole = latest.isSelf === true ? '你（用户）' : latest.isSelf === false ? '对方（联系人）' : '身份未确认的发送者';

  const lines = [
    clockLine(now),
    '',
    '联系人画像：',
    compactProfile(ctx.profile),
    '',
    '最近聊天（按时间正序；方括号内是发送时间）：',
    historyText || '（无）',
    '',
    `最近一条消息（来自${latestRole}${latest.speaker ? ' ' + latest.speaker : ''}${latestStamp}）：`,
    latest.text || '（无）'
  ];
  if (ctx.identityUnknown > 0) {
    lines.push('', `（这段聊天里有 ${ctx.identityUnknown} 条发送者无法确认，只能当上下文。）`);
  }
  const avoid = (Array.isArray(ctx.avoid) ? ctx.avoid : []).map((t) => String(t || '').trim()).filter(Boolean);
  if (avoid.length) {
    lines.push('', '这些说法已经给过用户，换一批不同的：', ...avoid.map((t) => `- ${t}`));
  }
  if (String(userHint || '').trim()) {
    lines.push('', '用户这次希望表达的想法（优先满足，仍由用户的身份说出来）：', String(userHint).trim());
  }
  lines.push(
    '',
    `请给出 ${planCount} 组不同风格的方案，每组 1~${maxMessagesPerPlan} 条消息，每条不超过 ${maxMessageChars} 个字。`,
    '只输出 JSON 数组，不要任何解释。'
  );
  return lines.join('\n');
}

function parseTurn(text) {
  const array = extractJsonArray(text);
  return Array.isArray(array) ? array : null;
}

async function run({ ctx, config, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  try {
    const contact = String(ctx && ctx.contact || '').trim();
    if (!contact) return { ok: false, error: '没有联系人' };
    const dir = ensureWorkspace(contact);
    const sessionId = sessionIdFor(contact, dir);
    const send = (text, initialPrompt = '') => web.promptAndWait({
      sessionId,
      text,
      cwd: dir,
      timeoutMs,
      initialPrompt,
      waitForTurnEnd: true
    });

    const firstTurn = turnText(ctx, {
      userHint: ctx.userHint,
      planCount: ctx.planCount,
      maxMessagesPerPlan: ctx.maxMessagesPerPlan,
      maxMessageChars: ctx.maxMessageChars
    });
    // DSH 的首轮只会发 initialPrompt：规则和第一轮内容必须拼在一起，
    // 否则第一次生成会拿到一段没有聊天的提示词。
    const first = await send(firstTurn, `${instructionText(ctx)}\n\n---\n\n${firstTurn}`);
    if (!first.ok) return { ok: false, error: first.error || '深度会话没有返回' };
    let array = parseTurn(first.text);
    if (!array) {
      // 只重试一次：把「你上一条不是合法 JSON」再发一遍，仍然失败就交给直连回退
      const second = await send('你上一条回复不是合法的 JSON 数组。请只输出 JSON 数组，不要任何其他文字。');
      if (second.ok) array = parseTurn(second.text);
      if (!array) return { ok: false, error: '深度会话输出无法解析为 JSON' };
      return { ok: true, array, text: second.text, sessionId };
    }
    return { ok: true, array, text: first.text, sessionId };
  } catch (error) {
    // DSH 没起来 / 网络异常 / 工作区准备失败：都退化成「不可用」，由调用方回退直连
    return { ok: false, error: String((error && error.message) || error) };
  }
}

// 同一联系人串行：DSH 会话一轮没结束就再发，会把上下文弄乱
function generate({ ctx, config, timeoutMs } = {}) {
  const contact = String(ctx && ctx.contact || '').trim() || 'default';
  const previous = queues.get(contact) || Promise.resolve();
  const job = previous.then(() => run({ ctx, config, timeoutMs }));
  queues.set(contact, job.then(() => {}, () => {}));
  return job;
}

async function reset(contact) {
  const name = String(contact || '').trim();
  if (!name) return { ok: false, error: '没有联系人' };
  const dir = workspaceDir(name);
  const sessionId = sessionIdFor(name, dir);
  queues.delete(name);
  return web.sessionExists({ sessionId }).then((exists) => ({ ok: true, exists: !!(exists && exists.value && exists.value.exists), sessionId }));
}

module.exports = { generate, run, reset, sessionIdFor, workspaceDir, instructionText, turnText };
