'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 独立数据目录：这些用例要真的建库、入库
process.env.XIAOTIHU_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaotihu-identity-'));
// 深度会话指向一个不存在的端口：验证「DSH 不可用 → 回退直连」这条兜底链路
process.env.XIAOTIHU_DSH_WEB_URL = 'http://127.0.0.1:1';

const chatDb = require('../core/memory/chat-db');
const { ingestMessages } = require('../core/ingest/pipeline');
const { generateReplySuggestions, identityCoverage } = require('../core/reply/suggestions');
const { buildReplySuggestionsPrompt } = require('../core/engine/prompts/reply-suggestions');

const CONTACT_TARGET = { kind: 'contact', name: '林夏', remark: '林夏', members: [] };

function cfg(selfNicknames = []) {
  return { selfNicknames, capture: { enabled: true, replySuggestions: { enabled: true } } };
}

function msg(name, ts, content, type = 'text') {
  return { name, ts, type, content };
}

function startMock(onRequest) {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch {}
      const prompt = String(((payload.messages || [])[0] || {}).content || '');
      const content = await onRequest(prompt, payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock', choices: [{ message: { role: 'assistant', content } }] }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

test('采集入库：私聊里除联系人外的发送者直接记成用户本人（不依赖本人昵称）', () => {
  ingestMessages([
    msg('林夏', '2026-11-20 10:00', '早'),
    msg('另一个昵称', '2026-11-20 10:01', '早呀')
  ], CONTACT_TARGET, { config: cfg([]) });

  const doc = chatDb.contactContext('林夏', { limit: 10, config: cfg([]) });
  assert.deepStrictEqual(doc.recentMessages.map((m) => m.isOwner), [false, true]);
});

test('采集入库：配了本人昵称后，身份按昵称判定并落库', () => {
  ingestMessages([
    msg('林夏', '2026-11-21 09:00', '在吗'),
    msg('六壹', '2026-11-21 09:01', '在的')
  ], CONTACT_TARGET, { config: cfg(['六壹']) });

  const doc = chatDb.contactContext('林夏', { limit: 6, config: cfg(['六壹']) });
  const rows = doc.recentMessages.filter((m) => m.ts >= '2026-11-21 09:00');
  assert.deepStrictEqual(rows.map((m) => m.isOwner), [false, true]);
});

test('身份覆盖：库里 isOwner 全为空的旧数据，才被认为「判不出来」', () => {
  const empty = identityCoverage([{ name: 'A', content: 'x' }, { name: 'B', content: 'y' }]);
  assert.strictEqual(empty.known, 0);
  assert.deepStrictEqual(empty.names.sort(), ['A', 'B']);

  const mixed = identityCoverage([{ name: 'A', isOwner: false }, { name: 'B' }]);
  assert.strictEqual(mixed.known, 1);
  assert.strictEqual(mixed.unknown, 1);
});

test('升级前的历史数据（is_owner 为空）：读取时也能判出用户本人', () => {
  chatDb.ingestMessages('历史联系人', [
    { name: '历史联系人', ts: '2026-11-01 10:00', type: 'text', content: '在吗' },
    { name: '某个旧昵称', ts: '2026-11-01 10:01', type: 'text', content: '在' }
  ], { kind: 'contact' });

  const doc = chatDb.contactContext('历史联系人', { limit: 10 });
  assert.deepStrictEqual(doc.recentMessages.map((m) => m.isOwner), [false, true], '私聊里非联系人发送者应判为用户本人');
});

test('三条以上无法归属的发送者：不生成建议，给出可操作提示', async () => {
  const target = { kind: 'contact', name: '阿蓝', remark: '', members: [] };
  ingestMessages([
    msg('阿甲', '2026-11-22 10:00', '在吗'),
    msg('阿乙', '2026-11-22 10:01', '在'),
    msg('阿丙', '2026-11-22 10:02', '好久不见')
  ], target, { config: cfg([]) });

  const r = await generateReplySuggestions({ contact: '阿蓝', config: cfg([]) });
  assert.strictEqual(r.ok, false);
  assert.match(String(r.error), /昵称/);
});

test('提示词带当前时间与每条消息的时间戳，最近一条带「距今多久」', () => {
  const now = new Date(2026, 8, 15, 14, 0, 0).getTime();
  const prompt = buildReplySuggestionsPrompt({
    contact: '罗卜头',
    selfNicknames: ['六壹'],
    now,
    history: [
      msg('六壹', '2026-09-15 12:10', '我一会儿给你发个操作效果演示'),
      msg('罗卜头', '2026-09-15 12:12', '可以')
    ],
    latestMessage: { text: '可以', speaker: '罗卜头', isSelf: false, timestamp: '2026-09-15 12:12' },
    planCount: 3,
    maxMessagesPerPlan: 3,
    maxMessageChars: 40
  });

  assert.ok(prompt.includes('当前时间：09-15 14:00'), '要有当前时间');
  assert.ok(prompt.includes('[09-15 12:10] 你：我一会儿给你发个操作效果演示'), '每条历史都要带时间');
  assert.ok(prompt.includes('发送于 09-15 12:12'), '最近一条要带发送时间');
  assert.ok(prompt.includes('1 小时前'), '要给出相对时间');
  assert.ok(prompt.includes('贴合时间'), '要求里要说明如何处理时间差');
});

test('身份未确认的条数会写进提示词，提醒模型不要当成联系人说的话', () => {
  const prompt = buildReplySuggestionsPrompt({
    contact: 'X',
    selfNicknames: ['我'],
    identityUnknown: 2,
    history: [{ name: '?', ts: '2026-09-15 12:10', type: 'text', content: '嗯' }]
  });
  assert.ok(prompt.includes('2 条发送者无法确认'));
});

// ── 本批锚点 ────────────────────────────────────────────────────────────
test('本批最新消息比库里新：按复制内容生成，而不是对着旧消息', async () => {
  const prompts = [];
  const srv = await startMock((prompt) => {
    prompts.push(prompt);
    return '[{"tone":"自然","messages":["收到"]}]';
  });
  const port = srv.address().port;
  const config = {
    selfNicknames: [],
    capture: { enabled: true, replySuggestions: { enabled: true } },
    engine: { provider: 'ollama', providers: { ollama: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'mock' } } }
  };
  try {
    const r = await generateReplySuggestions({
      contact: '林夏',
      config,
      latestBatch: { text: '明天的会改到几点', speaker: '林夏', ts: '2026-11-23 09:00', isSelf: false }
    });
    assert.strictEqual(r.ok, true, r.error);
    assert.ok(prompts[0].includes('明天的会改到几点'), '最新一条要用本批复制的内容');
    assert.ok(prompts[0].includes('发送于 11-23 09:00'), '要带上本批消息的时间');
  } finally {
    srv.close();
  }
});

test('深度会话：首轮才注入长期规则，后续轮只给新内容', () => {
  const { instructionText, turnText } = require('../core/agent/suggest-session');
  const ctx = {
    contact: '林夏',
    remark: '林夏',
    selfNicknames: ['六壹'],
    profile: { 关系: '同事' },
    history: [
      { name: '林夏', ts: '2026-11-20 10:00', type: 'text', content: '早', isOwner: false },
      { name: '六壹', ts: '2026-11-20 10:01', type: 'text', content: '早呀', isOwner: true }
    ],
    latestMessage: { text: '早呀', speaker: '六壹', isSelf: true, timestamp: '2026-11-20 10:01' },
    identityUnknown: 0,
    avoid: ['在吗 / 忙不忙'],
    userHint: '随便聊两句',
    now: new Date(2026, 10, 20, 10, 30).getTime()
  };

  const instructions = instructionText(ctx);
  assert.ok(instructions.includes('长期规则'), '首轮要带规则');
  assert.ok(instructions.includes('只输出 JSON'), '首轮要带输出契约');

  const turn = turnText(ctx, { userHint: ctx.userHint, planCount: 3, maxMessagesPerPlan: 3, maxMessageChars: 40 });
  assert.ok(!turn.includes('长期规则'), '后续轮不能再重复规则，否则每轮都在付同样的钱');
  assert.ok(turn.includes('当前时间：11-20 10:30'), '每轮要有当前时间');
  assert.ok(turn.includes('[11-20 10:00] 对方：早'), '每轮要有带时间的历史');
  assert.ok(turn.includes('这些说法已经给过用户'), '每轮要带上不要重复的清单');
  assert.ok(turn.includes('随便聊两句'), '每轮要带上用户补充');
});

test('深度模式：DSH 会话不可用时回退直连，用户仍能拿到建议', async () => {
  const srv = await startMock(() => '[{"tone":"自然","messages":["收到"]}]');
  const port = srv.address().port;
  const config = {
    selfNicknames: [],
    capture: { enabled: true, replySuggestions: { enabled: true } },
    agent: {},
    engine: { provider: 'ollama', providers: { ollama: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'mock' } } }
  };
  try {
    const r = await generateReplySuggestions({ contact: '林夏', deep: true, config });
    assert.strictEqual(r.ok, true, r.error);
    assert.deepStrictEqual(r.suggestion.plans[0].messages, ['收到']);
  } finally {
    srv.close();
  }
});
