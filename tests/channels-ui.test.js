'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

class Element {
  constructor(tag) {
    this.tagName = tag;
    this.nodeType = 1;
    this.children = [];
    this.listeners = {};
    this.attributes = {};
    this.className = '';
    this._textContent = '';
    this.disabled = false;
    this.classList = {
      add: name => { if (!this.className.split(' ').includes(name)) this.className += ` ${name}`; },
      remove: name => { this.className = this.className.split(' ').filter(item => item !== name).join(' '); },
      toggle: (name, enabled) => enabled ? this.classList.add(name) : this.classList.remove(name)
    };
  }
  get textContent() { return this._textContent + this.children.map(child => child.textContent || '').join(''); }
  set textContent(value) { this._textContent = String(value); this.children = []; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); }
  async dispatch(name, event = {}) {
    if (name === 'click' && this.onclick) await this.onclick(event);
    for (const callback of this.listeners[name] || []) await callback(event);
  }
  all() { return [this, ...this.children.filter(child => child instanceof Element).flatMap(child => child.all())]; }
}

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };
const mountUrl = pathToFileURL(path.resolve(__dirname, '../dashboard/src/views/channels.mjs')).href;

test('消息渠道中管理思必驰语音来源并直达已有录音导入流程', async () => {
  const previous = { document: global.document, fetch: global.fetch, sessionStorage: global.sessionStorage };
  const root = new Element('main');
  const navigations = [];
  const requests = [];
  let aiworks = { connected: true, persistent: true };
  global.document = {
    createElement: tag => new Element(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text) })
  };
  global.sessionStorage = { setItem() {} };
  global.fetch = async url => {
    requests.push(String(url));
    if (String(url).endsWith('/api/import/aiworks')) return Response.json(aiworks);
    if (String(url).endsWith('/api/wechat/status')) return Response.json({ configured: false });
    if (String(url).endsWith('/api/email/status')) return Response.json({ enabled: false });
    if (String(url).endsWith('/api/web-search/status')) return Response.json({ enabled: false });
    throw new Error(`Unexpected request ${url}`);
  };
  let view;
  try {
    const { mount } = await import(mountUrl);
    view = mount(root, { navigate: (...args) => navigations.push(args) });
    await settle();

    let indexItem = root.all().find(node => node.attributes['data-channel-id'] === 'aiworks');
    assert.ok(indexItem);
    assert.match(indexItem.textContent, /思必驰录音/);
    assert.match(indexItem.textContent, /已连接/);

    const channelButton = indexItem.children.find(node => node.className.split(' ').includes('channel-index-main'));
    await channelButton.dispatch('click');
    assert.match(root.textContent, /语音硬件 · 转写录入/);
    assert.match(root.textContent, /确认后写入联系人时间线/);
    assert.match(root.textContent, /手动选择已同步笔记，不会自动拉取/);

    const manage = root.all().find(node => node.tagName === 'button' && node.textContent === '管理设备与导入');
    await manage.dispatch('click');
    assert.deepEqual(navigations.at(-1), ['chat-import', { source: 'aiworks', returnToChannel: true }]);

    await root.all().find(node => node.tagName === 'button' && node.textContent === '检查账号状态').dispatch('click');
    assert.equal(root.all().find(node => node.className.split(' ').includes('channel-inline-status')).textContent, '思必驰账号已连接');

    aiworks = { connected: false, persistent: true };
    await view.show({ channel: 'aiworks' });
    indexItem = root.all().find(node => node.attributes['data-channel-id'] === 'aiworks');
    assert.match(indexItem.textContent, /未连接/);
    assert.ok(requests.filter(url => url.endsWith('/api/import/aiworks')).length >= 3);
  } finally {
    view?.hide();
    Object.assign(global, previous);
  }
});
