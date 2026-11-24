'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createAiworks } = require('../core/import/aiworks');
const { createRouter } = require('../core/api/router');

test('a recording becomes separate chat messages, with stable ownership and deduplication across archive', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tinypelican-aiworks-'));
  process.env.XIAOTIHU_DATA_DIR = directory;
  const chatDb = require('../core/memory/chat-db');
  const archive = require('../core/memory/archive');
  let token = '';
  let asrContent = '00:00:01 说话人1: 我到门口了\r\n00:00:04 说话人2: 我下来接你\r\n00:00:05 说话人3: 旁人的发言';
  const aiworks = createAiworks({
    tokens: { read: async () => token, save: async value => { token = value; }, clear: async () => { token = ''; } },
    fetchImpl: async (url, options) => {
      assert.equal(new URL(url).origin, 'https://aiworks.cn');
      assert.equal(options.headers.Authorization, 'Bearer sample-token');
      assert.equal(options.redirect, 'error');
      const data = url.includes('/note/list?')
        ? { list: [{ noteUid: 'test-note', title: '见面', createTime: '2025-10-01 10:00:00' }], total: 1 }
        : { asrContent, title: '见面', createTime: '2025-10-01 10:00:00' };
      return Response.json({ code: '0', data });
    }
  });
  const router = createRouter();
  require('../core/api/routes/aiworks')(router, {
    readBody: async req => JSON.stringify(req.body),
    json(res, status, body) { Object.assign(res, { status, body }); }
  }, { aiworks, chatDb });
  const call = async (method, suffix, body, origin = 'http://127.0.0.1:18791') => {
    const response = { setHeader() {} };
    const req = { method, url: '/api/import/aiworks' + suffix, body,
      headers: { host: '127.0.0.1:18791', origin, 'content-type': 'application/json' } };
    assert.equal(await router.match(req, response), true);
    return response;
  };
  try {
    assert.equal((await call('POST', '/connect', { token: 'sample-token' }, 'https://example.com')).status, 403);
    assert.equal((await call('POST', '/connect', { token: 'sample-token' })).body.connected, true);
    assert.equal(JSON.stringify((await call('GET', '')).body).includes('sample-token'), false);
    assert.equal((await call('GET', '/notes')).body.notes[0].uid, 'test-note');
    const preview = (await call('GET', '/notes/test-note')).body;
    assert.equal(preview.createdAt, '2025-10-01T02:00:00.000Z');
    assert.deepEqual(preview.segments.map(segment => segment.speaker), ['说话人1', '说话人2', '说话人3']);
    const input = { uid: preview.uid, version: preview.version, contact: '小雨', startedAt: preview.createdAt,
      roles: { 说话人1: 'self', 说话人2: 'contact', 说话人3: 'skip' } };

    assert.equal((await call('POST', '/commit', { ...input, roles: {} })).status, 400);
    assert.equal(chatDb.getMember('小雨'), null);
    const local = new Date('2025-10-01T02:00:03.000Z');
    const pad = value => String(value).padStart(2, '0');
    const localTs = `${local.getFullYear()}-${local.getMonth() + 1}-${local.getDate()} ${local.getHours()}:${pad(local.getMinutes())}:${pad(local.getSeconds())}`;
    chatDb.ingestMessages('小雨', [{ name: '小雨', ts: localTs, content: '微信：已经到了吗' }]);
    assert.equal((await call('POST', '/commit', input)).body.added, 2);
    assert.equal((await call('POST', '/commit', input)).body.added, 0);
    const expected = [
      ['我', true, 'aiworks', '2025-10-01T02:00:01.000Z', '我到门口了'],
      ['小雨', false, undefined, localTs, '微信：已经到了吗'],
      ['小雨', false, 'aiworks', '2025-10-01T02:00:04.000Z', '我下来接你']
    ];
    const project = messages => messages.map(message => [message.sender, message.isOwner, message.source, message.ts, message.content]);
    assert.deepEqual(project(chatDb.messages('小雨').messages), expected);
    const latest = chatDb.messages('小雨', '', 2).messages;
    assert.deepEqual(project(latest), expected.slice(1));
    assert.deepEqual(project(chatDb.messages('小雨', '', 2, false, latest[0].ts, latest[0].id).messages), expected.slice(0, 1));
    chatDb.archiveExpired('小雨');
    const oldArchive = new DatabaseSync(archive.archivePath('小雨'));
    try { oldArchive.exec('DROP INDEX idx_message_time; ALTER TABLE message DROP COLUMN ts_ms'); }
    finally { oldArchive.close(); }
    assert.equal(archive.stats('小雨').total, 3);
    assert.deepEqual(project(chatDb.archiveMessages('小雨').messages), expected);
    const archived = chatDb.archiveMessages('小雨', '', 2).messages;
    assert.deepEqual(project(chatDb.archiveMessages('小雨', archived[0].ts, 2, archived[0].id).messages), expected.slice(0, 1));
    assert.equal((await call('POST', '/commit', input)).body.added, 0);

    asrContent += '\n00:00:07 说话人2: 走吧';
    assert.equal((await call('POST', '/commit', input)).status, 409);
    const refreshed = (await call('GET', '/notes/test-note')).body;
    assert.equal((await call('POST', '/commit', { ...input, version: refreshed.version })).body.added, 1);
    assert.equal((await call('POST', '/disconnect', {})).body.connected, false);
    assert.equal((await call('GET', '/notes')).status, 422);
    const text = '我：今天见面很开心\n对方：我也是';
    const pasted = await call('POST', '/preview-text', { text });
    assert.deepEqual(pasted.body.segments.map(segment => segment.speaker), ['我', '对方']);
    assert.equal((await call('POST', '/commit', { text, contact: '小雨', startedAt: preview.createdAt,
      roles: { 我: 'self', 对方: 'contact' } })).body.added, 2);
  } finally {
    chatDb.db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
