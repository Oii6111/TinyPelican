'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

class Element {
  constructor(tag) {
    this.tag = tag;
    this.nodeType = 1;
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.classList = { add() {} };
    this.value = '';
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this.attributes[key] = value; if (key === 'value') this.value = value; }
  addEventListener(key, callback) { this.listeners[key] = callback; }
  removeAttribute(key) { delete this.attributes[key]; }
  all() { return [this, ...this.children.filter(child => child instanceof Element).flatMap(child => child.all())]; }
  querySelectorAll(selector) {
    const tags = selector.split(',').map(tag => tag.trim());
    return this.all().filter(node => tags.includes(node.tag));
  }
}

const settle = async () => { for (let pass = 0; pass < 8; pass++) await new Promise(setImmediate); };

test('recording import is accessible from onboarding and opens the target chat after confirmation', async () => {
  const previous = { document: global.document, fetch: global.fetch };
  const root = new Element('section');
  const routes = [];
  const segments = [{ speaker: '说话人1', time: '00:01', text: '你好' }, { speaker: '说话人2', time: '00:03', text: '好久不见' }];
  const commits = [];
  global.document = { createElement: tag => new Element(tag), createTextNode: text => ({ nodeType: 3, textContent: text }) };
  global.fetch = async (url, options) => {
    if (url === '/api/romance/home') return Response.json({ primary: null });
    if (url === '/api/settings') return Response.json({});
    if (url === '/api/contacts') return Response.json([]);
    if (url === '/api/import/aiworks') return Response.json({ connected: true, persistent: true });
    if (url === '/api/import/aiworks/notes?page=1') return Response.json({ notes: [{ uid: 'test', title: '见面录音' }] });
    if (url === '/api/import/aiworks/notes/test') return Response.json({ uid: 'test', version: 'preview', createdAt: '2026-11-23T05:00:00Z', segments });
    if (url === '/api/import/aiworks/commit') {
      commits.push(JSON.parse(options.body));
      return Response.json({ contact: '小雨', added: 2 });
    }
    throw new Error('Unexpected request ' + url);
  };
  const { mount } = await import('../dashboard/src/views/romance-home.mjs');
  const instance = mount(root, { navigate: (...args) => routes.push(args) });
  const click = label => root.all().find(node => node.tag === 'button' && node.textContent === label).listeners.click();
  try {
    instance.show();
    await settle();
    click('思必驰录音导入');
    await settle();
    await click('读取云端笔记');
    await click('见面录音');
    root.all().find(node => node.attributes.id === 'aiworks-contact').value = '小雨';
    await click('导入聊天记录');
    assert.equal(commits.length, 0);
    const [first, second] = root.all().filter(node => node.tag === 'select');
    first.value = 'self';
    second.value = 'contact';
    await click('导入聊天记录');
    assert.deepEqual(commits[0], { uid: 'test', version: 'preview', contact: '小雨', startedAt: '2026-11-23T05:00:00.000Z',
      roles: { 说话人1: 'self', 说话人2: 'contact' } });
    click('查看聊天记录');
    assert.deepEqual(routes, [['romance-relationships', { contactName: '小雨', tab: 'history' }]]);
  } finally {
    instance.hide();
    Object.assign(global, previous);
  }
});

test('the import page exposes clipboard settings and opens generic recording import without an account', async () => {
  const previous = { document: global.document, fetch: global.fetch };
  const root = new Element('section');
  const requests = [];
  global.document = { createElement: tag => new Element(tag), createTextNode: text => ({ nodeType: 3, textContent: text }) };
  global.fetch = async url => {
    requests.push(url);
    if (url === '/api/settings') return Response.json({ selfNicknames: ['我'] });
    if (url === '/api/import/aiworks') return Response.json({ connected: false });
    throw new Error('Unexpected request ' + url);
  };
  const { mount } = await import('../dashboard/src/views/chat-import.mjs');
  const page = mount(root, { navigate() {} });
  const find = label => root.all().find(node => node.textContent === label);
  try {
    page.show();
    await settle();
    assert.ok(find('微信复制导入'));
    assert.ok(root.all().some(node => node.textContent?.includes('手动多选消息并复制')));
    assert.ok(find('未连接'));
    const count = requests.length;
    find('粘贴转写').listeners.click();
    assert.ok(find('导入录音转写'));
    assert.ok(root.all().some(node => node.tag === 'textarea'));
    assert.deepEqual(requests.slice(count), []);
    find('返回聊天导入').listeners.click();
    await settle();
    assert.ok(find('选择文件'));
  } finally {
    page.hide();
    Object.assign(global, previous);
  }
});

test('capture entry saves multiple owner names and rolls back failed feature changes', async () => {
  const previous = { document: global.document, fetch: global.fetch };
  const requests = [];
  let fail = false;
  global.document = { createElement: tag => new Element(tag), createTextNode: text => ({ nodeType: 3, textContent: text }) };
  global.fetch = async (url, options) => {
    assert.equal(url, '/api/settings');
    requests.push(JSON.parse(options.body));
    return Response.json(fail ? { error: 'offline' } : { ok: true }, { status: fail ? 500 : 200 });
  };
  try {
    const { captureEntry, parseSelfNicknames } = await import('../dashboard/src/components/capture-entry.mjs');
    assert.deepEqual(parseSelfNicknames('小林， 林同学,小林； Lin\n'), ['小林', '林同学', 'Lin']);
    const saved = [];
    const root = captureEntry({ selfNicknames: ['旧昵称'], capture: { enabled: false, replySuggestions: { enabled: true } } }, patch => saved.push(patch));
    const control = label => root.all().find(node => node.attributes['aria-label'] === label);
    const capture = control('剪贴板自动导入');
    assert.equal(capture.checked, false);
    assert.equal(control('AI 建议回复').checked, true);
    const names = control('我的微信昵称');
    names.value = '小林，林同学,小林';
    const save = root.all().find(node => node.textContent === '保存昵称');
    await save.listeners.click();
    assert.deepEqual(requests.at(-1), { selfNicknames: ['小林', '林同学'] });
    assert.deepEqual(saved.at(-1), requests.at(-1));
    names.value = ' ， ';
    await save.listeners.click();
    assert.equal(requests.length, 1);
    capture.checked = true;
    await capture.listeners.change();
    assert.deepEqual(requests.at(-1), { capture: { enabled: true } });
    fail = true;
    capture.checked = false;
    await capture.listeners.change();
    assert.equal(capture.checked, true);
    assert.equal(capture.disabled, false);
  } finally { Object.assign(global, previous); }
});

test('fresh installations enable capture and suggestions while preserving explicit opt-outs', () => {
  const { DEFAULTS, deepMerge } = require('../core/lib/config');
  assert.equal(DEFAULTS.capture.enabled, true);
  assert.equal(DEFAULTS.capture.replySuggestions.enabled, true);
  const config = deepMerge(DEFAULTS, { capture: { enabled: false, replySuggestions: { enabled: false } } });
  assert.equal(config.capture.enabled, false);
  assert.equal(config.capture.replySuggestions.enabled, false);
});

test('creating the first relationship opens the dashboard and subsequent visits keep it', async () => {
  const previous = { document: global.document, fetch: global.fetch, setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
  let primary = null;
  const routes = [];
  const relationship = { id: 'relationship-1', contactName: '小林', stage: '了解中', messageCount: 8, lastMessageAt: '2026-11-06 20:53' };
  global.document = { createElement: tag => new Element(tag), createTextNode: text => ({ nodeType: 3, textContent: text }) };
  global.setTimeout = () => 1;
  global.clearTimeout = () => {};
  global.fetch = async (url, options = {}) => {
    let result;
    if (url === '/api/romance/home') result = { primary, relationships: primary ? [primary] : [], schedules: [] };
    else if (url === '/api/romance/daily-actions') result = { date: '2026-11-15', contacts: [] };
    else if (url === '/api/settings') result = { selfNicknames: ['我'], capture: { enabled: true } };
    else if (url === '/api/contacts') result = [{ name: '小林', messages: 8 }];
    else if (url === '/api/romance/relationships' && options.method === 'POST') result = { relationship };
    else if (url === '/api/romance/relationships') result = { relationships: [] };
    else if (url === '/api/romance/relationships/relationship-1/primary') { primary = relationship; result = { ok: true }; }
    else throw new Error(`Unexpected endpoint: ${url}`);
    return new Response(JSON.stringify(result));
  };
  try {
    const { mount } = await import(pathToFileURL(path.resolve(__dirname, '../dashboard/src/views/romance-home.mjs')).href);
    const root = new Element('section');
    const instance = mount(root, { navigate: (...args) => routes.push(args) });
    const findText = text => root.all().find(element => element.textContent === text);
    instance.show();
    await settle();
    await findText('创建这段关系').listeners.click();
    assert.ok(findText('在微信复制，在微信继续聊'));
    assert.ok(findText('今日行动'));
    assert.equal(findText('今日行动提示'), undefined);
    assert.equal(root.all().some(element => element.tag === 'ol'), false);
    assert.ok(findText('8'));
    for (const [title, type] of [['帮我想想怎么回复', 'reply'], ['理解彼此的感受', 'analysis'], ['复盘最近的聊天', 'review']]) {
      const button = root.all().find(element => element.tag === 'button' && element.all().includes(findText(title)));
      button.listeners.click();
      assert.deepEqual(routes.at(-1), ['romance-coach', { relationshipId: relationship.id, type }]);
    }
    findText('去安排一次见面').listeners.click();
    assert.deepEqual(routes.at(-1), ['schedule-dashboard']);
    findText('管理关系').listeners.click();
    assert.deepEqual(routes.at(-1), ['romance-relationships']);
    findText('导入与添加关系').listeners.click();
    assert.ok(findText('第一步 · 导入微信聊天'));
    findText('返回当前关系').listeners.click();
    assert.ok(findText('在微信复制，在微信继续聊'));
    instance.hide();
    instance.show();
    await settle();
    assert.ok(findText('在微信复制，在微信继续聊'));
    assert.equal(root.all().some(element => element.tag === 'ol'), false);
    instance.hide();
  } finally { Object.assign(global, previous); }
});

test('romance home defaults to automatic capture, persists nickname and advances when captured messages appear', async () => {
  const previous = { document: global.document, fetch: global.fetch, setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
  let callback;
  let contacts = [];
  let saved;
  let unavailable = false;
  let settings = { selfNicknames: [], capture: { enabled: false } };
  global.document = { createElement: tag => new Element(tag), createTextNode: text => ({ nodeType: 3, textContent: text }) };
  global.setTimeout = handler => { callback = handler; return 1; };
  global.clearTimeout = () => { callback = null; };
  global.fetch = async (url, options = {}) => {
    let result;
    if (url === '/api/romance/home') result = { primary: null };
    else if (url === '/api/contacts') {
      if (unavailable) throw new Error('Core restarting');
      result = contacts;
    }
    else if (url === '/api/settings' && options.method === 'POST') {
      saved = JSON.parse(options.body);
      settings = saved;
      result = { ...saved, restarting: true };
    } else if (url === '/api/settings') result = settings;
    else throw new Error(`Unexpected endpoint: ${url}`);
    return new Response(JSON.stringify(result));
  };
  try {
    const { mount } = await import(pathToFileURL(path.resolve(__dirname, '../dashboard/src/views/romance-home.mjs')).href);
    const root = new Element('section');
    const instance = mount(root, { navigate() {} });
    instance.show();
    await settle();
    assert.equal(root.all().some(element => element.tag === 'textarea'), false);
    assert.equal(root.all().some(element => element.attributes.type === 'file'), false);
    const findText = text => root.all().find(element => element.textContent === text);
    assert.ok(findText('保存昵称，开启自动导入'));
    const nickname = root.all().find(element => element.attributes.id === 'romance-self-nickname');
    nickname.listeners.input({ target: { value: '本人昵称' } });
    await findText('保存昵称，开启自动导入').listeners.click();
    assert.deepEqual(saved, { selfNicknames: ['本人昵称'], capture: { enabled: true } });
    assert.ok(callback);
    unavailable = true;
    await callback();
    assert.ok(root.all().some(element => element.textContent?.startsWith('暂时无法读取')));
    assert.ok(callback);
    unavailable = false;
    contacts = [{ name: '小明', lastMessageId: 8 }];
    await callback();
    assert.ok(findText('创建这段关系'));
    assert.equal(root.all().find(element => element.tag === 'option').attributes.value, '小明');
    assert.equal(callback, null);
    instance.hide();
    assert.equal(callback, null);
  } finally { Object.assign(global, previous); }
});

test('existing contact chat records are usable immediately without saving settings or copying again', async () => {
  const previous = { document: global.document, fetch: global.fetch, setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
  const requests = [];
  global.document = { createElement: tag => new Element(tag), createTextNode: text => ({ nodeType: 3, textContent: text }) };
  global.setTimeout = () => 1;
  global.clearTimeout = () => {};
  global.fetch = async (url, options = {}) => {
    requests.push([url, options.method]);
    const responses = {
      '/api/romance/home': { primary: null, relationships: [{ contactName: '已有关系' }] },
      '/api/settings': { selfNicknames: ['本人'], capture: { enabled: true } },
      '/api/contacts': [{ name: '已有关系', messages: 5 }, { name: '已入库对象', messages: 12 }, { name: '空联系人', messages: 0 }, { name: '本人', messages: 2 }]
    };
    return new Response(JSON.stringify(responses[url]));
  };
  try {
    const { mount } = await import(pathToFileURL(path.resolve(__dirname, '../dashboard/src/views/romance-home.mjs')).href);
    const root = new Element('section');
    const instance = mount(root, { navigate() {} });
    instance.show();
    await settle();
    assert.deepEqual(root.all().filter(element => element.tag === 'option').map(element => element.attributes.value), ['已入库对象']);
    assert.ok(root.all().some(element => element.textContent === '创建这段关系'));
    assert.equal(requests.some(([, method]) => method === 'POST'), false);
    instance.hide();
  } finally { Object.assign(global, previous); }
});
