'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.XIAOTIHU_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pelican-webui-'));
const dshWeb = require('../core/agent/dsh-web-client');
const webAuth = require('../core/agent/dsh-web-auth');
const register = require('../core/api/routes/dsh-webui');

test('DSH 页面连接：复用服务、HttpOnly 登录交接及错误处理', async (context) => {
  const routes = new Map();
  register({
    get(route, callback) { routes.set(`GET ${route}`, callback); },
    post(route, callback) { routes.set(`POST ${route}`, callback); }
  }, {
    config: {}, json(res, code, data) { res.status = code; res.data = data; }
  });
  const handler = routes.get('POST /api/agent/webui');
  assert.ok(handler, '应当注册 POST /api/agent/webui');
  const invoke = async (headers = {}) => {
    const response = { headers: {}, setHeader(name, value) { this.headers[name] = value; } };
    await handler({ headers: { host: '127.0.0.1:18791', ...headers } }, response);
    return response;
  };
  let launches = 0;
  let requests = [];
  let refreshes = [];
  context.mock.method(dshWeb, 'launchWeb', async () => { launches++; return { ok: true, started: false }; });
  context.mock.method(webAuth, 'ensureCookie', async (options) => { refreshes.push(options.force === true); return 'dsh-auth-test=v1.payload.signature'; });
  context.mock.method(global, 'fetch', async (url, options) => {
    requests.push({ url: String(url), options });
    return new Response('DSH');
  });
  const connected = await invoke({ origin: 'http://127.0.0.1:18791' });
  assert.equal(connected.status, 200);
  assert.deepEqual(connected.data, { url: 'http://127.0.0.1:18791/dsh/' });
  const connectedCookies = [].concat(connected.headers['Set-Cookie'] || []);
  assert.ok(connectedCookies.some((value) => /; Path=\/; HttpOnly; SameSite=Strict$/.test(value)));
  assert.equal(connected.headers['Cache-Control'], 'no-store');
  assert.equal(JSON.stringify(connected.data).includes('signature'), false);
  assert.equal(requests[0].options.headers.Cookie, 'dsh-auth-test=v1.payload.signature');
  assert.equal(launches, 1);

  assert.equal((await invoke({ origin: 'https://other.example' })).status, 403);
  assert.equal((await invoke({ 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await invoke({ host: 'localhost:18791' })).status, 400);
  assert.equal(launches, 1);

  refreshes = [];
  const replaced = await invoke({ cookie: 'dsh-auth-old=old; xtp_session=keep' });
  const replacedCookies = [].concat(replaced.headers['Set-Cookie'] || []);
  assert.ok(replacedCookies.some((value) => value.startsWith('dsh-auth-old=;')));
  assert.ok(replacedCookies.some((value) => value.startsWith('dsh-auth-test=')));

  requests = [];
  refreshes = [];
  let attempts = 0;
  global.fetch = async () => new Response('', { status: ++attempts === 1 ? 401 : 200 });
  assert.equal((await invoke()).status, 200);
  assert.deepEqual(refreshes, [false, true]);
  global.fetch = async () => new Response('', { status: 401 });
  const expired = await invoke();
  assert.equal(expired.status, 503);
  assert.match(expired.data.error, /登录已失效/);
  assert.equal(expired.headers['Set-Cookie'], undefined);

  dshWeb.launchWeb = async () => ({ ok: false });
  assert.match((await invoke()).data.error, /尚未就绪/);
  dshWeb.launchWeb = async () => { throw new Error('private detail'); };
  assert.match((await invoke()).data.error, /无法连接/);
});

test('情感大师的联系人备选里没有群，也没有群里还没添加的人', async () => {
  const chatDb = require('../core/memory/chat-db');
  const { ingestMessages } = require('../core/ingest/pipeline');
  chatDb.ingestMessages('小雨', [{ name: '小雨', ts: '2026-11-20 10:00', type: 'text', content: '在吗' }]);
  // 一个群，外加只在群里出现过的老王（kind='member'）
  ingestMessages([{ name: '老王', ts: '2026-11-20 10:05', type: 'text', content: '几个' }],
    { kind: 'group', name: '读书会', displayName: '读书会', remark: '读书会', members: ['老王'] });

  const routes = new Map();
  register({
    get(route, callback) { routes.set(`GET ${route}`, callback); },
    post(route, callback) { routes.set(`POST ${route}`, callback); }
  }, {
    config: {},
    readBody: async req => JSON.stringify(req.body || {}),
    json(res, code, data) { res.status = code; res.data = data; }
  });
  const invoke = async (route, body = {}) => {
    const response = { headers: {}, setHeader(name, value) { this.headers[name] = value; } };
    await routes.get(route)({ headers: { host: '127.0.0.1:18791', origin: 'http://127.0.0.1:18791' }, body }, response);
    return response;
  };

  const list = await invoke('GET /api/agent/coach/contacts');
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.contacts.map(item => item.name), ['小雨'], '群和未添加的人都不该出现在备选里');

  // 就算前端绕过列表直接点，也不让群进情感大师
  const group = await invoke('POST /api/agent/coach/contact', { contactName: '读书会' });
  assert.equal(group.status, 400);
  assert.match(group.data.error, /群聊和群里还没添加的人/);
  const stranger = await invoke('POST /api/agent/coach/contact', { contactName: '老王' });
  assert.equal(stranger.status, 400);
  const missing = await invoke('POST /api/agent/coach/contact', { contactName: '不存在的人' });
  assert.equal(missing.status, 404);
  const contact = await invoke('POST /api/agent/coach/contact', { contactName: '小雨' });
  assert.equal(contact.status, 200, '真人联系人照常可以进情感大师');
});

test('DSH 登录交接接口受小鹈鹕登录保护', async () => {
  const { createServer } = require('../core/server');
  const server = createServer({ config: { auth: { enabled: true, username: 'test', password: 'test-password' } } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/agent/webui', { method: 'POST' });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('set-cookie'), null);
    const embedded = await fetch('http://127.0.0.1:' + server.address().port + '/dsh/');
    assert.equal(embedded.status, 401);
    assert.equal(embedded.headers.get('set-cookie'), null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
