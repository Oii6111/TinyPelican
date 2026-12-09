'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

class Element {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.listeners = {}; this.attributes = {}; this.nodeType = 1;
    this.className = ''; this.textContent = ''; this.value = ''; this.style = {};
    this.classList = { add: (name) => { this.className += ' ' + name; }, remove: (name) => { this.className = this.className.split(' ').filter((item) => item !== name).join(' '); }, toggle: (name, enabled) => enabled ? this.classList.add(name) : this.classList.remove(name) };
  }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute(key, value) { this.attributes[key] = value; if (key === 'value') this.value = value; }
  addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); }
  dispatch(name, event = {}) { for (const callback of this.listeners[name] || []) callback(event); }
  all() { return [this, ...this.children.filter((child) => child instanceof Element).flatMap((child) => child.all())]; }
  querySelector(selector) {
    const segments = selector.split(' ');
    const first = this.all().find((element) => segments[0].startsWith('.') ? element.className.split(' ').includes(segments[0].slice(1)) : element.tagName === segments[0]);
    return segments.length > 1 ? first?.querySelector(segments.slice(1).join(' ')) || null : first || null;
  }
  getBoundingClientRect() { return { height: 420 }; }
  focus() { global.document.activeElement = this; }
  setSelectionRange() {}
}

test('新话题先展开四方向而不请求生成；选择、来源、回填与重试分离', async () => {
  const previous = { document: global.document, window: global.window, fetch: global.fetch, setInterval: global.setInterval };
  const root = new Element('div');
  let suggestion = { id: 'first', contact: '联系人', sourceMessage: '你好', mode: 'reply', plans: [{ tone: '自然', messages: ['你好呀'] }] };
  const calls = [];
  let fail = false;
  global.document = { getElementById: () => root, createElement: (tag) => new Element(tag), createTextNode: (text) => ({ nodeType: 3, textContent: text }), activeElement: null };
  global.window = { addEventListener() {} };
  global.setInterval = () => 0;
  global.fetch = async (url, options) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, body });
    if (url.endsWith('/current')) return new Response(JSON.stringify({ suggestion, pending: null }));
    if (url.endsWith('/new-topic')) {
      if (fail) return new Response(JSON.stringify({ ok: false, error: '联网失败，请重试', suggestion }));
      suggestion = { ...suggestion, id: 'topic', mode: 'new_topic', direction: body.direction, plans: [{ tone: '分享', messages: ['这件事还挺有意思的'], sources: [{ id: 'source-1', title: '来源事件', url: 'https://example.com', publishedAt: null }] }] };
      return new Response(JSON.stringify({ ok: true, suggestion }));
    }
    return new Response(JSON.stringify({ ok: true, suggestion }));
  };
  const settle = async () => { for (let pass = 0; pass < 5; pass++) await new Promise(setImmediate); };
  const button = (text) => root.all().find((node) => node.tagName === 'button' && node.textContent === text);
  try {
    await import(pathToFileURL(path.resolve(__dirname, '../dashboard/src/suggestion-card.mjs')).href);
    await settle();
    button('💡 开始新话题').dispatch('click');
    assert.ok(button('随便聊聊') && button('聊点新鲜的') && button('更了解对方') && button('回顾历史'));
    assert.equal(calls.filter((call) => call.url.endsWith('/new-topic')).length, 0);
    button('聊点新鲜的').dispatch('click');
    await settle();
    assert.deepEqual(calls.find((call) => call.url.endsWith('/new-topic')).body, { direction: 'fresh', deep: false, expectedId: 'first' });
    const source = root.all().find((node) => node.tagName === 'a');
    assert.match(source.textContent, /发布时间未知/);
    let stopped = false;
    source.dispatch('click', { stopPropagation: () => { stopped = true; } });
    assert.equal(stopped, true);
    assert.equal(calls.some((call) => call.url.endsWith('/apply')), false);
    root.querySelector('.plan').dispatch('click');
    await settle();
    assert.deepEqual(calls.find((call) => call.url.endsWith('/apply')).body, { plan: 0 });
    fail = true;
    button('💡 开始新话题').dispatch('click');
    button('聊点新鲜的').dispatch('click');
    await settle();
    assert.ok(button('重试聊点新鲜的'));
    assert.ok(button('随便聊聊'));
    assert.match(root.querySelector('.msg-text').textContent, /这件事/);
  } finally { Object.assign(global, previous); }
});

test('切换联系人会清理草稿并释放旧请求，迟到的结果不会覆盖新卡片', async () => {
  const previous = { document: global.document, window: global.window, fetch: global.fetch, setInterval: global.setInterval };
  const root = new Element('div');
  const card = (id, contact) => ({ id, contact, sourceMessage: `${contact} 发来的聊天`, mode: 'reply', plans: [{ tone: '自然', messages: [`回复 ${contact}`] }] });
  const first = card('a', '甲');
  const second = card('b', '乙');
  let suggestion = first;
  let pending = null;
  let poll;
  let finishFirst;
  let finishPaste;
  let finishStaleRead;
  let delayNextPoll = false;
  const requests = [];
  global.document = { getElementById: () => root, createElement: (tag) => new Element(tag), createTextNode: (text) => ({ nodeType: 3, textContent: text }), activeElement: null };
  global.window = { addEventListener() {} };
  global.setInterval = fn => { poll = fn; return 0; };
  global.fetch = async (url, options) => {
    requests.push({ url, body: options.body ? JSON.parse(options.body) : null });
    if (url.endsWith('/current')) {
      if (delayNextPoll) {
        delayNextPoll = false;
        return new Promise(resolve => { finishStaleRead = resolve; });
      }
      return Response.json({ suggestion, pending });
    }
    if (url.endsWith('/regenerate')) return new Promise(resolve => { finishFirst = resolve; });
    if (url.endsWith('/b/apply')) return new Promise(resolve => { finishPaste = resolve; });
    throw new Error(`Unexpected operation ${url}`);
  };
  const settle = async () => { for (let pass = 0; pass < 5; pass++) await new Promise(setImmediate); };
  const busy = () => root.className.split(' ').includes('busy');
  const status = () => root.querySelector('.status').textContent;
  try {
    const url = pathToFileURL(path.resolve(__dirname, '../dashboard/src/suggestion-card.mjs'));
    await import(url.href + '?contact-switch');
    await settle();
    const input = root.querySelector('.hint');
    input.value = '甲的草稿';
    input.dispatch('input');
    root.querySelector('.deep').dispatch('click');
    await settle();
    assert.deepEqual(requests.find(call => call.url.endsWith('/regenerate')).body, { hint: '甲的草稿', rotate: false, deep: true, expectedId: 'a' });
    assert.equal(busy(), true);

    delayNextPoll = true;
    const oldPoll = poll();
    suggestion = null;
    pending = { startedAt: '乙在生成', contact: '乙', mode: 'fast', sourceMessage: '乙的新聊天' };
    await poll();
    assert.equal(root.querySelector('.hint').value, '');
    assert.doesNotMatch(root.querySelector('.source').textContent, /甲/);
    assert.equal(status(), '');
    assert.equal(busy(), true, '乙在生成时仅保留自己的忙碌状态');

    suggestion = second;
    pending = null;
    await poll();
    finishStaleRead(Response.json({ suggestion: first, pending: null }));
    await oldPoll;
    assert.equal(busy(), false);
    assert.match(root.querySelector('.contact').textContent, /乙/);
    root.querySelector('.plan').dispatch('click');
    await settle();
    assert.ok(finishPaste, '乙可在甲的深度请求返回前回填');
    finishFirst(Response.json({ ok: false, error: '甲的旧请求已过期' }));
    await settle();
    assert.equal(busy(), true, '甲迟到的回调不能解锁乙的回填');
    assert.equal(status(), '正在填入微信…');
    finishPaste(Response.json({ ok: true, done: true }));
    await settle();
    assert.equal(busy(), false);
    assert.match(status(), /已填入/);
    assert.match(root.querySelector('.msg-text').textContent, /回复 乙/);
  } finally { Object.assign(global, previous); }
});
