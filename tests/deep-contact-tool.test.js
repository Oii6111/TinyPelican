'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pelican-native-contact-'));
process.env.XIAOTIHU_DATA_DIR = dataDir;
const chatDb = require('../core/memory/chat-db');
const { sessionIdForContact } = require('../core/agent/deep-reply-session');
const tasks = require('../core/memory/stores/tasks');
const schedules = require('../core/memory/stores/schedules');
const intents = require('../core/memory/stores/intents');
const { saveContactRelationshipFields } = require('../core/memory/stores/contacts');
const old = days => new Date(Date.now() - days * 86400000).toISOString();
const memberSession = name => ({ agent: { id: sessionIdForContact({ contactId: chatDb.getMember(name).id, contact: name }) } });
let tool;

async function invoke(args, exec) {
  return JSON.parse(await tool.execute(args, exec));
}

test.before(async () => {
  const { apply } = await import('../core/agent/deep-contact-tool.mjs');
  apply({ tools: { register(value) { tool = value; } } });
  assert.equal(tool.name, 'read_reply_contact');
});

test.after(() => {
  chatDb.db.close();
  const actual = fs.realpathSync(dataDir);
  assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(actual).startsWith('pelican-native-contact-'));
  fs.rmSync(actual, { recursive: true, force: true });
});

test('native context returns only the named contact and explicitly linked records', async () => {
  chatDb.ingestMessages('上下文甲', [{ name: '上下文甲', ts: old(0), type: 'text', content: '我能改到明天吗？', source: 'aiworks', externalId: 'native-context-fixture', isOwner: false }], { remark: '共同备注' });
  chatDb.ingestMessages('上下文乙', [], { remark: '共同备注' });
  saveContactRelationshipFields('上下文甲', { socialGoal: '自然沟通', notes: '先确认时间' });
  tasks.createTask({ title: '打电话', source: { contact: '上下文甲' } });
  tasks.createTask({ title: '另一个人的任务', source: { contact: '上下文乙' } });
  tasks.createTask({ title: '未关联任务' });
  schedules.createSchedule({ title: '公园散步', startAt: old(0), source: { contact: '上下文甲' } });
  schedules.createSchedule({ title: '另一个人的日程', startAt: old(0), source: { contact: '上下文乙' } });
  intents.saveIntents([
    { id: 'i1', status: 'pending_confirm', contact: '上下文甲', type: 'todo', summary: '确认地点' },
    { id: 'i2', status: 'pending_confirm', contact: '上下文乙', type: 'todo', summary: '另一个人的意图' }
  ]);

  const result = await invoke({ contact: '上下文甲', scope: 'context' }, memberSession('上下文甲'));
  assert.equal(result.ok, true);
  assert.equal(result.contact.contact, '上下文甲');
  assert.equal(result.contact.relationship.notes, '先确认时间');
  assert.equal(result.contact.recentMessages[0].isOwner, false);
  assert.equal(result.contact.recentMessages[0].source, 'aiworks');
  assert.deepEqual(result.records.tasks.map(item => item.title), ['打电话']);
  assert.deepEqual(result.records.schedules.map(item => item.title), ['公园散步']);
  assert.deepEqual(result.records.pendingIntents.map(item => item.summary), ['确认地点']);
  assert.doesNotMatch(JSON.stringify(result), /上下文乙|另一个人|未关联任务/);
});

test('native tool denies cross-contact, alias, missing identity and mismatched data directory uniformly', async () => {
  chatDb.ingestMessages('权限甲', [], { remark: '甲的备注' });
  chatDb.ingestMessages('权限乙', []);
  const actor = memberSession('权限甲');
  const unknown = await invoke({ contact: '不存在的联系人', scope: 'context' }, actor);
  assert.deepEqual(unknown, { ok: false, error: '当前会话无权读取这个联系人的资料。' });
  assert.deepEqual(await invoke({ contact: '权限乙', scope: 'archive', keyword: '不会泄露' }, actor), unknown);
  assert.deepEqual(await invoke({ contact: '甲的备注', scope: 'context' }, actor), unknown);
  assert.deepEqual(await invoke({ contact: '权限甲', scope: 'context' }), unknown);
  assert.deepEqual(await invoke({ contact: '权限甲', scope: 'context' }, { agent: { id: '普通对话' } }), unknown);

  const contactId = chatDb.getMember('权限甲').id;
  let otherDataId;
  try {
    process.env.XIAOTIHU_DATA_DIR = path.join(dataDir, '另一版本');
    otherDataId = sessionIdForContact({ contactId, contact: '权限甲' });
  } finally { process.env.XIAOTIHU_DATA_DIR = dataDir; }
  assert.deepEqual(await invoke({ contact: '权限甲', scope: 'context' }, { agent: { id: otherDataId } }), unknown);
});

test('literal hot and archived searches keep sender attribution, pagination and contact isolation', async () => {
  const keyword = '摄影_%';
  chatDb.ingestMessages('历史甲', [
    ...Array.from({ length: 26 }, (_, index) => ({ name: '历史甲', ts: old(120 + index), type: 'text', content: `${keyword} 旧消息 ${index}`, isOwner: false, source: 'aiworks', externalId: 'archive-fixture-' + index })),
    { name: '我', ts: old(0), type: 'text', content: `${keyword} 新消息`, isOwner: true },
    { name: '历史甲', ts: old(0), type: 'text', content: '摄影X非字面匹配', isOwner: false }
  ]);
  chatDb.ingestMessages('历史乙', [{ name: '历史乙', ts: old(0), type: 'text', content: `${keyword} 另一个联系人`, isOwner: false }], { remark: '历史甲' });
  chatDb.archiveExpired('历史甲');

  const actor = memberSession('历史甲');
  const hot = await invoke({ contact: '历史甲', scope: 'recent', keyword }, actor);
  assert.deepEqual(hot.messages.map(row => [row.content, row.isOwner]), [[`${keyword} 新消息`, true]]);

  const first = await invoke({ contact: '历史甲', scope: 'archive', keyword }, actor);
  assert.equal(first.hasMore, true);
  assert.equal(first.total, 26);
  assert.equal(first.messages.length, 25);
  const last = await invoke({ contact: '历史甲', scope: 'archive', keyword, page: 2 }, actor);
  assert.equal(last.hasMore, false);
  assert.deepEqual(last.messages.map(row => [row.content, row.isOwner, row.source]), [[`${keyword} 旧消息 25`, false, 'aiworks']]);
});

test('newly imported old messages remain searchable before and after the archive sweep', async () => {
  const contact = '待归档甲';
  const keyword = '离线_%';
  const text = `${keyword} 一条新导入的旧消息`;
  chatDb.ingestMessages(contact, [
    { name: contact, ts: old(180), type: 'text', content: text, isOwner: false },
    { name: contact, ts: old(179), type: 'text', content: '离线X 不应匹配', isOwner: false }
  ]);
  chatDb.ingestMessages('待归档乙', [{ name: '待归档乙', ts: old(181), type: 'text', content: `${keyword} 另一人`, isOwner: false }]);
  const actor = memberSession(contact);
  const search = scope => invoke({ contact, scope, keyword }, actor);
  assert.deepEqual((await search('recent')).messages.map(row => row.content), [text]);
  assert.equal((await search('archive')).total, 0);

  chatDb.archiveExpired(contact);
  assert.deepEqual((await search('recent')).messages, []);
  const archived = await search('archive');
  assert.equal(archived.total, 1);
  assert.deepEqual(archived.messages.map(row => [row.content, row.isOwner]), [[text, false]]);
});
