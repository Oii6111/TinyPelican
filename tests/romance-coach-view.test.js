'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

class Element {
  constructor(tag) { this.tag = tag; this.nodeType = 1; this.children = []; this.attributes = {}; this.listeners = {}; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this.attributes[key] = value; }
  getAttribute(key) { return this.attributes[key]; }
  addEventListener(key, callback) { (this.listeners[key] ||= []).push(callback); }
  dispatchEvent(event) { for (const callback of this.listeners[event.type] || []) callback(event); }
  all() { return [this, ...this.children.filter(child => child instanceof Element).flatMap(child => child.all())]; }
}

const settle = async () => { for (let pass = 0; pass < 8; pass++) await new Promise(setImmediate); };

test('relationship shortcut waits for contact selection before applying its draft', async context => {
  const { view, find, sidebar } = await fixture(context);
  await view.show({ relationshipId: 'first', type: 'reply' });
  await settle();
  let resolveSelection;
  const selected = [];
  const drafts = [];
  find('iframe').contentWindow = { __TP_EMBED__: {
    selectCoachContact(name) {
      selected.push(name);
      return new Promise(resolve => { resolveSelection = resolve; });
    },
    setCoachDraft(text) { drafts.push(text); return 'applied'; }
  } };
  sidebar.dispatchEvent(new Event('dsh-coach-workspace-ready'));
  sidebar.dispatchEvent(new Event('dsh-coach-input-ready'));
  assert.equal(selected.length, 1);
  assert.equal(drafts.length, 0);
  resolveSelection(true);
  await settle();
  assert.equal(drafts.length, 1);
  assert.ok(drafts[0].includes(selected[0]));
});

async function fixture(context) {
  const keys = ['document', 'fetch', 'location', 'setTimeout', 'clearTimeout'];
  const previous = Object.fromEntries(keys.map(key => [key, global[key]]));
  const root = new Element('section');
  const requests = [];
  const planRequests = [];
  const timers = new Map();
  let connection = { url: 'http://localhost:18791/dsh/' };
  let unavailable = false;
  let plan = { contactName: '小雨', relationshipId: 'first', sessionId: 'action-session' };
  let planStatus = 200;
  global.document = {
    createElement: tag => new Element(tag),
    createTextNode: text => ({ nodeType: 3, textContent: text }),
    getElementById: id => root.all().find(element => element.attributes.id === id)
  };
  global.location = { origin: 'http://localhost:18791' };
  global.setTimeout = callback => { const id = Symbol(); timers.set(id, callback); return id; };
  global.clearTimeout = id => timers.delete(id);
  global.fetch = async (url, options) => {
    requests.push(url);
    if (url.startsWith('/api/romance/daily-actions/')) {
      planRequests.push({ url, body: JSON.parse(options.body) });
      return typeof plan === 'function' ? plan() : Response.json(plan, { status: planStatus });
    }
    if (url === '/api/agent/webui') return Response.json(connection, { status: unavailable ? 503 : 200 });
    if (url === '/api/romance/relationships') return Response.json({ relationships: [{ id: 'first', contactName: '小雨' }] });
    if (url === '/api/unread/read') return Response.json({ ok: true });
    throw new Error(`Unexpected endpoint: ${url}`);
  };
  context.after(() => Object.assign(global, previous));
  const { mount } = await import(pathToFileURL(path.resolve(__dirname, '../dashboard/src/views/romance-coach.mjs')).href);
  const view = mount(root);
  const find = tag => root.all().find(element => element.tag === tag);
  return {
    root, view, find, requests, timers, planRequests,
    sidebar: document.getElementById('dsh-sidebar-host'),
    setConnection(value, failed = false) { connection = value; unavailable = failed; },
    setPlan(value, status = 200) { plan = value; planStatus = status; }
  };
}

test('coach loads native DSH once and preserves the iframe across navigation', async context => {
  const { root, view, find, requests, timers, sidebar } = await fixture(context);
  assert.equal(requests.length, 0);
  await view.show({ relationshipId: 'first', type: 'reply' });
  await settle();
  const frame = find('iframe');
  assert.equal(frame.getAttribute('src'), 'http://localhost:18791/dsh/');
  assert.equal(root.all().some(element => element.tag === 'textarea'), false);
  assert.ok(root.all().some(element => element.textContent?.includes('关于小雨')));
  sidebar.dispatchEvent(new Event('dsh-sidebar-ready'));
  assert.equal(frame.hidden, false);
  assert.equal(timers.size, 0);
  view.hide();
  await view.show();
  await settle();
  assert.equal(find('iframe'), frame);
  assert.equal(requests.filter(url => url === '/api/agent/webui').length, 1);
  assert.equal(requests.some(url => url.includes('/coach/chat')), false);
});

test('coach rejects a foreign iframe URL and reconnects through the native endpoint', async context => {
  const fixtureState = await fixture(context);
  const { view, root, find, sidebar } = fixtureState;
  fixtureState.setConnection({ url: 'https://example.com/dsh/' });
  await view.show();
  await settle();
  assert.equal(find('iframe').getAttribute('src'), undefined);
  assert.ok(root.all().some(element => element.textContent?.includes('地址与当前应用不匹配')));
  fixtureState.setConnection({ url: 'http://localhost:18791/dsh/' });
  const retry = root.all().find(element => element.textContent === '重新连接');
  await retry.listeners.click[0]();
  sidebar.dispatchEvent(new Event('dsh-sidebar-ready'));
  assert.equal(find('iframe').hidden, false);
});

test('coach shows startup failures and times out when DSH never becomes ready', async context => {
  const fixtureState = await fixture(context);
  const { root, view, timers, find } = fixtureState;
  fixtureState.setConnection({ error: 'DSH 尚未启动' }, true);
  await view.show();
  await settle();
  assert.ok(root.all().some(element => element.textContent === 'DSH 尚未启动'));
  fixtureState.setConnection({ url: 'http://localhost:18791/dsh/' });
  const retry = root.all().find(element => element.textContent === '重新连接');
  await retry.listeners.click[0]();
  [...timers.values()][0]();
  assert.equal(find('iframe').hidden, true);
  assert.ok(root.all().some(element => element.textContent?.includes('加载超时')));
});

test('daily actions open their exact DSH session after readiness without replacing a draft', async context => {
  const { view, find, sidebar, requests } = await fixture(context);
  await view.show({ actionId: 'today-action' });
  const opened = [];
  const drafts = [];
  const selected = [];
  find('iframe').contentWindow = { __TP_EMBED__: {
    selectCoachContact: name => { selected.push(name); return true; },
    openCoachSession: async (name, sessionId) => { opened.push({ name, sessionId }); return true; },
    setCoachDraft: text => { drafts.push(text); return 'applied'; }
  } };
  assert.equal(opened.length, 0);
  sidebar.dispatchEvent(new Event('dsh-coach-workspace-ready'));
  sidebar.dispatchEvent(new Event('dsh-sidebar-ready'));
  await settle();
  assert.deepEqual(opened, [{ name: '小雨', sessionId: 'action-session' }]);
  assert.equal(selected.length, 0);
  assert.equal(drafts.length, 0);
  assert.equal(requests.includes('/api/romance/relationships'), false);
  view.hide();
  await view.show({ actionId: 'today-action' });
  await settle();
  assert.equal(opened.length, 2);
  assert.equal(opened[1].sessionId, opened[0].sessionId);
  assert.equal(drafts.length, 0);
});

test('missing action sessions expose explicit recreation instead of submitting automatically', async context => {
  const state = await fixture(context);
  state.setPlan({ code: 'plan_session_missing', error: '原计划会话已删除' }, 409);
  await state.view.show({ actionId: 'today-action' });
  assert.equal(state.planRequests.length, 1);
  assert.equal(state.planRequests[0].body.recreate, false);
  const retry = state.root.all().find(element => element.textContent === '重新创建计划');
  assert.equal(retry.hidden, false);
  state.setPlan({ contactName: '小雨', relationshipId: 'first', sessionId: 'replacement-session' });
  await retry.listeners.click[0]();
  assert.equal(state.planRequests.length, 2);
  assert.equal(state.planRequests[1].body.recreate, true);
});

test('late action requests cannot navigate after leaving the coach', async context => {
  const state = await fixture(context);
  let respond;
  state.setPlan(() => new Promise(resolve => { respond = resolve; }));
  const showing = state.view.show({ actionId: 'today-action' });
  await settle();
  const opened = [];
  state.find('iframe').contentWindow = { __TP_EMBED__: {
    selectCoachContact: () => true,
    openCoachSession: async (...args) => { opened.push(args); return true; }
  } };
  state.view.hide();
  respond(Response.json({ contactName: '小雨', relationshipId: 'first', sessionId: 'action-session' }));
  await showing;
  state.sidebar.dispatchEvent(new Event('dsh-coach-workspace-ready'));
  await settle();
  assert.equal(opened.length, 0);
});
