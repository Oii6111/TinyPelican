'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

class Element {
  constructor(tag) {
    this.tag = tag;
    this.nodeType = 1;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.scrollLeft = 0;
    this.value = '';
    this.open = false;
    this.disabled = false;
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children.map(child => child?.nodeType ? child : { nodeType: 3, textContent: String(child) }); }
  setAttribute(key, value) {
    this.attributes[key] = value;
    if (key === 'open' || key === 'disabled') this[key] = true;
  }
  getAttribute(key) { return this.attributes[key]; }
  addEventListener(key, handler) { this.listeners[key] = handler; }
  all() { return [this, ...this.children.filter(child => child instanceof Element).flatMap(child => child.all())]; }
  set textContent(value) { this.text = value; if (this.tag === 'textarea') this.value = value; }
  get textContent() { return this.text; }
}

const settle = async () => { for (let pass = 0; pass < 12; pass++) await new Promise(setImmediate); };

async function fixture(context, initial) {
  const previous = { document: global.document, fetch: global.fetch, setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
  const requests = [];
  const timers = new Map();
  const listeners = new Map();
  const routes = [];
  let data = initial;
  let failFeedback = false;
  let feedbackErrorStatus = 500;
  let goalDelay = null;
  global.document = {
    visibilityState: 'visible',
    createElement: tag => new Element(tag),
    createTextNode: text => ({ nodeType: 3, textContent: text }),
    addEventListener: (key, handler) => listeners.set(key, handler),
    removeEventListener: key => listeners.delete(key)
  };
  global.setTimeout = (handler, delay) => { const key = Symbol(); timers.set(key, { handler, delay }); return key; };
  global.clearTimeout = key => timers.delete(key);
  global.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ url, body });
    if (url === '/api/romance/daily-actions') return Response.json(data);
    if (url.endsWith('/generate')) {
      for (const contact of data.contacts) if (contact.status === 'missing' || contact.relationshipId === body.relationshipId) contact.status = 'queued';
      return Response.json({ ok: true }, { status: 202 });
    }
    if (url.endsWith('/feedback')) {
      if (failFeedback) return Response.json({ error: feedbackErrorStatus === 409 ? '推荐已更新，请刷新后再操作。' : '保存失败' }, { status: feedbackErrorStatus });
      const id = url.split('/').at(-2);
      data.contacts.flatMap(contact => contact.actions).find(action => action.id === id).status = body.status;
      return Response.json({ ok: true });
    }
    if (url.startsWith('/api/romance/relationships/')) {
      if (goalDelay) await goalDelay;
      const contact = data.contacts.find(item => item.relationshipId === url.split('/').at(-1));
      contact.goal = body.goal;
      contact.missingGoal = !body.goal;
      contact.hasNewData = true;
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected endpoint: ${url}`);
  };
  const { mountDailyActions } = await import('../dashboard/src/components/daily-actions.mjs');
  const view = mountDailyActions({ navigate: (...args) => routes.push(args) });
  context.after(() => { view.hide(); Object.assign(global, previous); });
  return {
    view, requests, timers, listeners, routes,
    setData(value) { data = value; },
    failFeedback(status = 500) { failFeedback = true; feedbackErrorStatus = status; },
    delayGoal(promise) { goalDelay = promise; },
    find: key => view.element.all().find(node => node.attributes['data-daily-control'] === key),
    text: value => view.element.all().find(node => node.textContent?.includes(value))
  };
}

function sample(status = 'ready') {
  return { date: '2026-11-15', contacts: [
    { contactName: '小雨', label: '小雨', relationshipId: 'rain', goal: '', missingGoal: true, status, generatedAt: '2026-11-15T08:00:00', actions: status === 'missing' ? [] : [
      { id: 'rain-action', status: 'pending', kind: 'topic', title: '聊聊最近看的电影', summary: '接着她昨天提到的电影，问一个轻松的问题。', reason: '最近主动分享了感兴趣的电影。', evidence: [{ type: 'message', label: '小雨', text: '<script>原文只作为文本展示</script>' }] }
    ] },
    { contactName: '小夏', label: '夏夏', relationshipId: 'summer', goal: '了解共同兴趣', status: 'error', error: '模型暂时不可用', actions: [] }
  ] };
}

test('daily cards preserve contacts, show evidence and hand the selected action to the coach', async context => {
  const fixtureState = await fixture(context, sample());
  const { view, requests, routes, find, text } = fixtureState;
  view.show();
  await settle();
  assert.ok(text('聊聊最近看的电影'));
  assert.ok(text('夏夏'));
  assert.ok(text('模型暂时不可用'));
  assert.ok(text('<script>原文只作为文本展示</script>'));
  assert.equal(view.element.all().some(node => node.tag === 'script'), false);
  assert.equal(requests.some(request => request.url.endsWith('/generate')), false);
  find('plan:rain-action').listeners.click();
  assert.deepEqual(routes.at(-1), ['romance-coach', { actionId: 'rain-action' }]);
});

test('daily actions generate missing contacts once and stop polling while hidden', async context => {
  const { view, requests, timers, listeners } = await fixture(context, sample('missing'));
  view.show();
  view.show();
  await settle();
  assert.equal(requests.filter(request => request.url.endsWith('/generate')).length, 1);
  assert.equal([...timers.values()][0].delay, 2000);
  await [...timers.values()][0].handler();
  assert.equal(requests.filter(request => request.url.endsWith('/generate')).length, 1);
  view.hide();
  assert.equal(timers.size, 0);
  assert.equal(listeners.size, 0);
});

test('feedback can be completed and undone and failures do not hide the action', async context => {
  const { view, find, text, failFeedback } = await fixture(context, sample());
  view.show();
  await settle();
  await find('done:rain-action').listeners.click();
  assert.ok(text('已完成'));
  assert.equal(find('done:rain-action'), undefined);
  await find('undo:rain-action').listeners.click();
  assert.ok(find('done:rain-action'));
  failFeedback();
  await find('dismiss:rain-action').listeners.click();
  assert.ok(text('保存失败'));
  assert.ok(find('done:rain-action'));
});

test('editing a goal preserves the daily recommendation until an explicit refresh', async context => {
  const { view, find, text, requests } = await fixture(context, sample());
  view.show();
  await settle();
  find('goal:小雨').value = '这周约一次散步';
  await find('save:goal:小雨').listeners.click();
  assert.ok(text('你的目标：这周约一次散步'));
  assert.ok(text('有新资料'));
  assert.ok(text('聊聊最近看的电影'));
  assert.equal(requests.some(request => request.url.endsWith('/generate')), false);
  await find('generate:小雨').listeners.click();
  assert.deepEqual(requests.find(request => request.url.endsWith('/generate')).body, { relationshipId: 'rain', force: true });
});

test('feedback on a replaced recommendation refreshes the card instead of claiming success', async context => {
  const { view, find, text, setData, failFeedback } = await fixture(context, sample());
  view.show();
  await settle();
  const complete = find('done:rain-action');
  const updated = sample();
  updated.contacts[0].actions[0].id = 'new-rain-action';
  updated.contacts[0].actions[0].title = '新的建议';
  setData(updated);
  failFeedback(409);
  await complete.listeners.click();
  assert.equal(find('done:rain-action'), undefined);
  assert.ok(find('done:new-rain-action'));
  assert.ok(text('推荐已更新'));
});

test('visible refresh discovers a new local day without intercepting vertical scrolling', async context => {
  const { view, setData, timers, requests } = await fixture(context, sample());
  view.show();
  await settle();
  const next = sample('missing');
  next.date = '2026-11-16';
  setData(next);
  await [...timers.values()][0].handler();
  assert.equal(requests.filter(request => request.url.endsWith('/generate')).length, 1);
  const list = view.element.all().find(node => node.className === 'daily-actions-list');
  assert.ok(list);
  assert.equal(list.listeners.wheel, undefined);
});

test('todo rows omit contact headings and secondary content and never render null text', async context => {
  const data = sample();
  const { view } = await fixture(context, data);
  assert.equal(view.element.children.some(node => node.textContent === 'null'), false);
  view.show();
  await settle();
  const list = view.element.all().find(node => node.className === 'daily-actions-list');
  const row = list.children.find(node => node.className === 'daily-action-row');
  assert.equal(row.children.length, 6);
  assert.equal(row.children.filter(node => node.textContent === '小雨').length, 1);
  assert.equal(row.all().some(node => node.tag === 'details' || node.tag === 'textarea'), false);
  assert.equal(view.element.all().some(node => node.className === 'daily-contact-label'), false);
  const settings = view.element.children.find(node => node.tag === 'details');
  assert.equal(settings.open, false);
  assert.equal(view.element.children.some(node => node.textContent === 'null'), false);
});

test('goal input is disabled during save and an unsaved draft survives failed persistence', async context => {
  const { view, find, delayGoal } = await fixture(context, sample());
  view.show();
  await settle();
  let rejectSave;
  delayGoal(new Promise((resolve, reject) => { rejectSave = reject; }));
  const input = find('goal:小雨');
  input.value = '希望先了解彼此';
  input.listeners.input({ target: input });
  const saving = find('save:goal:小雨').listeners.click();
  assert.equal(find('goal:小雨').disabled, true);
  rejectSave(new Error('offline'));
  await saving;
  assert.equal(find('goal:小雨').disabled, false);
  assert.equal(find('goal:小雨').value, '希望先了解彼此');
});
