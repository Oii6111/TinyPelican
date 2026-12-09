'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dshWeb = require('../core/agent/dsh-web-client');
const { DEEP_REPLY_PRESET_ID } = require('../core/agent/system-prompt');
const { askDeepReply, sessionIdForContact } = require('../core/agent/deep-reply-session');

const original = {};
for (const name of ['initializeDefaultWorkspace', 'ensureNamedSession', 'renameSession', 'promptOwnTurn']) {
  original[name] = dshWeb[name];
}
const settle = async () => { for (let index = 0; index < 8; index++) await new Promise(setImmediate); };
const workspace = { workspaceId: 'native-default', path: 'C:/Fixture/Documents/deepseek-harness/default-workspace', title: 'Renamed' };
let prompts;
let sessions;
let renames;
let projectionTitle;
let promptHandler;

test.beforeEach(() => {
  prompts = [];
  sessions = [];
  renames = [];
  projectionTitle = '';
  promptHandler = async args => ({ ok: true, text: `suggestion:${args.text}` });
  dshWeb.initializeDefaultWorkspace = async () => ({ ok: true, value: workspace });
  dshWeb.ensureNamedSession = async args => { sessions.push(args); return { ok: true, value: { title: projectionTitle } }; };
  dshWeb.renameSession = async args => { renames.push(args); return { ok: true }; };
  dshWeb.promptOwnTurn = async args => { prompts.push(args); return promptHandler(args); };
});
test.after(() => {
  for (const [name, implementation] of Object.entries(original)) dshWeb[name] = implementation;
});

test('reply sessions use stable contact identity and a namespace distinct from regular chats', () => {
  const first = sessionIdForContact({ contactId: 17, contact: '小林' });
  assert.equal(first, sessionIdForContact({ contactId: 17, contact: '林小姐' }));
  assert.notEqual(first, sessionIdForContact({ contactId: 18, contact: '小林' }));
  assert.match(first, /^session-tinypelican-deep-reply-/);
  assert.notEqual(first, dshWeb.conversationSessionId('17', workspace.workspaceId, 'main'));
  assert.notEqual(first, dshWeb.conversationSessionId('17', workspace.workspaceId, 'coach'));
});

test('the same on-disk data directory retains a reply conversation across path spellings', () => {
  const directory = require('node:path').resolve(__dirname, '..');
  const contact = { contactId: 17, contact: '小林' };
  const saved = process.env.XIAOTIHU_DATA_DIR;
  try {
    process.env.XIAOTIHU_DATA_DIR = directory;
    const first = sessionIdForContact(contact);
    process.env.XIAOTIHU_DATA_DIR = process.platform === 'win32' ? directory.toLowerCase() + '/.' : directory + '/.';
    assert.equal(sessionIdForContact(contact), first);
  } finally {
    if (saved == null) delete process.env.XIAOTIHU_DATA_DIR;
    else process.env.XIAOTIHU_DATA_DIR = saved;
  }
});

test('uses the native default workspace and scopes the preset to its named session', async () => {
  const result = await askDeepReply({ contactId: 21, contact: '小林', remark: '同事', prompt: '结合上下文给出回复建议。' });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'suggestion:结合上下文给出回复建议。');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].workspaceId, workspace.workspaceId);
  assert.equal(sessions[0].cwd, workspace.path);
  assert.equal(sessions[0].agentPreset, DEEP_REPLY_PRESET_ID);
  assert.equal(sessions[0].sessionId, result.sessionId);
  assert.equal(prompts[0].sessionId, result.sessionId);
  assert.equal(renames[0].title, '深度回复 · 同事');
  projectionTitle = '用户命名';
  const next = await askDeepReply({ contactId: 21, contact: '小林', prompt: '再来一条。' });
  assert.equal(next.sessionId, result.sessionId);
  assert.equal(renames.length, 1, 'user titles must survive follow-ups');
});

test('a stale response is ignored and same-contact requests are serialized without cancelling user turns', async () => {
  let finishFirst;
  promptHandler = async () => new Promise(resolve => { finishFirst = resolve; });
  const first = askDeepReply({ contactId: 24, contact: '阿宁', prompt: '过期建议' });
  await settle();
  assert.equal(prompts.length, 1);
  promptHandler = async args => ({ ok: true, text: `latest:${args.text}` });
  const latest = askDeepReply({ contactId: 24, contact: '阿宁', prompt: '最新建议' });
  await settle();
  assert.equal(prompts.length, 1);
  finishFirst({ ok: true, text: 'stale result' });
  assert.equal((await first).stale, true);
  const newest = await latest;
  assert.equal(newest.ok, true);
  assert.equal(newest.text, 'latest:最新建议');
  assert.equal(prompts[0].sessionId, prompts[1].sessionId);
});

test('stale generation is skipped before DSH and DSH failures remain errors', async () => {
  assert.equal((await askDeepReply({ contactId: 25, contact: '小郑', prompt: '过期', isCurrent: () => false })).stale, true);
  assert.equal(prompts.length, 0);
  promptHandler = async () => ({ ok: false, error: 'DSH 这一轮没有产出回复' });
  const failed = await askDeepReply({ contactId: 26, contact: '小方', prompt: '失败' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /没有产出回复/);
});

test('timeout covers workspace initialization and prevents late prompt admission', async () => {
  let initialize;
  dshWeb.initializeDefaultWorkspace = () => new Promise(resolve => { initialize = resolve; });
  const result = await askDeepReply({ contactId: 28, contact: '小胡', prompt: '等待', timeoutMs: 30 });
  assert.equal(result.ok, false);
  assert.match(result.error, /超时/);
  initialize({ ok: true, value: workspace });
  await settle();
  assert.equal(prompts.length, 0);
});
