'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.XIAOTIHU_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pelican-import-content-'));
let handler;
require('../core/api/routes/import')({ post(route, callback) { if (route === '/api/import/content') handler = callback; } }, {
  json(response, status, body) { Object.assign(response, { status, body }); }
});

async function call(body) {
  const response = {};
  const request = { async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
  await handler(request, response);
  return response;
}

test('copied messages require a nickname before import and retain sender ownership', async () => {
  const text = '本人昵称\n2026年11月6日 10:00\n早上好\n\n小明\n2026年11月6日 10:01\n你好';
  assert.equal((await call({ mode: 'clipboard', text })).status, 400);
  const response = await call({ mode: 'clipboard', text, selfNickname: '本人昵称' });
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(response.body.contacts), ['小明']);
  const messages = require('../core/memory/chat-db').messages('小明').messages;
  assert.equal(messages.find(message => message.name === '本人昵称').isOwner, true);
  assert.equal(require('../core/memory/stores/romance-relationships').list().relationships.some(item => item.contactName === '小明'), true);
  assert.equal((await call({ mode: 'clipboard', text, selfNickname: '本人昵称' })).body.added, 0);
});

test('ChatLab file content imports through the same endpoint with owner ID', async () => {
  const text = [
    { _type: 'header', chatlab: { version: '0.0.2' }, meta: { type: 'private', name: '小红', ownerId: 'me' } },
    { _type: 'message', sender: 'me', accountName: '我的另一个昵称', timestamp: 1703001600, type: 0, content: '你好' },
    { _type: 'message', sender: 'other', accountName: '小红', timestamp: 1703001610, type: 0, content: '晚上见' }
  ].map(row => JSON.stringify(row)).join('\n');
  const response = await call({ mode: 'file', filename: 'export.jsonl', text });
  assert.equal(response.status, 200);
  assert.equal(response.body.format, 'chatlab');
  assert.equal(response.body.added, 2);
  assert.deepEqual(Object.keys(response.body.contacts), ['小红']);
});

test('教练预览、检索和归档历史按账号区分同名双方，并保留无法确认的发送者', async () => {
  const chat = require('../core/memory/chat-db');
  const name = '同名同学';
  const stamp = Math.floor(Date.now() / 1000);
  const rows = [
    { sender: 'mine', accountName: name, content: '转述：对方说“我会去”' },
    { sender: 'peer', accountName: name, content: '是我说的' }
  ];
  const text = JSON.stringify({ chatlab: {}, meta: { type: 'private', name, ownerId: 'mine' },
    messages: rows.map((row, i) => ({ ...row, type: 0, timestamp: stamp + i })) });
  assert.equal((await call({ mode: 'file', filename: 'chat.json', text })).body.added, 2);
  chat.ingestMessages(name, [{ name, content: '旧记录只有相同昵称', ts: new Date((stamp + 2) * 1000).toISOString() },
    { name: '未标注', content: '我说的是周末', ts: new Date((stamp + 3) * 1000).toISOString() }]);
  const expected = ['用户本人', '联系人', '身份未确认', '身份未确认'];
  assert.deepEqual(chat.contactContext(name).recentMessages.map(m => m.speakerRole), expected);
  assert.deepEqual(chat.searchMessages('转述', { contact: name }).map(m => m.isOwner), [true]);
  const { prepareContact } = require('../core/agent/coach-workspaces');
  const { path: directory } = prepareContact(name, { chatDb: chat, relationships: { list: () => ({ relationships: [] }) } });
  const history = () => fs.readFileSync(path.join(directory, 'chat-history.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(history().map(m => m.speakerRole), expected);
  const snapshot = JSON.parse(fs.readFileSync(path.join(directory, 'contact-context.json'), 'utf8'));
  assert.deepEqual(snapshot.recentMessages.map(m => m.isOwner), [true, false, null, null]);

  const same = { name, content: '好', ts: new Date((stamp + 4) * 1000).toISOString() };
  const twins = [{ ...same, isOwner: true }, { ...same, isOwner: false }];
  assert.equal(chat.ingestMessages(name, twins), 2);
  assert.equal(chat.ingestMessages(name, twins.reverse()), 0);
  const old = new Date(Date.now() - 150 * 86400000).toISOString();
  chat.ingestMessages(name, [{ name, content: '过去是本人发起', ts: old, isOwner: true }]);
  chat.archiveExpired(name);
  prepareContact(name, { chatDb: chat, relationships: { list: () => ({ relationships: [] }) } });
  assert.equal(history().find(m => m.content === '过去是本人发起').speakerRole, '用户本人');
  const legacy = { name, content: '归档后补充账号', ts: old };
  chat.ingestMessages(name, [legacy]);
  chat.archiveExpired(name);
  assert.equal(chat.ingestMessages(name, [{ ...legacy, isOwner: false }]), 0);
  assert.equal(chat.archiveMessages(name).messages.find(m => m.content === legacy.content).isOwner, false);
});

test('multiple nicknames remain separate owner identities during file import', async () => {
  const text = '本人甲\n2026年11月6日 11:00\n早上好\n\n本人乙\n2026年11月6日 11:01\n再见\n\n小李\n2026年11月6日 11:02\n你好';
  const response = await call({ mode: 'file', filename: 'chat.txt', text, selfNickname: '本人甲，本人乙,本人甲' });
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(response.body.contacts), ['小李']);
  const messages = require('../core/memory/chat-db').messages('小李').messages;
  assert.equal(messages.filter(message => message.isOwner).length, 2);
});
