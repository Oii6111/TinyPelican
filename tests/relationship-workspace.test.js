'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

class Element {
  constructor(tag) { this.tag = tag; this.nodeType = 1; this.children = []; this.listeners = {}; this.attributes = {}; this.value = ''; this.className = ''; this.hidden = false; this.text = ''; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.text = ''; this.children = children; }
  set textContent(value) { this.text = value; this.children = []; }
  get textContent() { return this.text + this.children.map(child => child.textContent || '').join(''); }
  setAttribute(key, value) { this.attributes[key] = value; if (key === 'hidden') this.hidden = true; if (key === 'value') this.value = value; }
  addEventListener(key, callback) { this.listeners[key] = callback; }
  all() { return [this, ...this.children.filter(child => child instanceof Element).flatMap(child => child.all())]; }
  async click() { await this.listeners.click?.({ currentTarget: this }); }
}

const settle = async () => { for (let pass = 0; pass < 6; pass++) await new Promise(setImmediate); };

async function fixture(context) {
  const previous = { document: global.document, fetch: global.fetch };
  const routes = [];
  const root = new Element('section');
  let delayed;
  let delay = false;
  global.document = { createElement: tag => new Element(tag), createTextNode: text => ({ nodeType: 3, textContent: text }) };
  global.fetch = async url => {
    if (url === '/api/contacts') return Response.json([{ name: 'Alice', remark: '小夏', messages: 2 }, { name: 'Bob', messages: 0 }]);
    if (url === '/api/romance/relationships') return Response.json({ primaryId: 'alice', relationships: [{ id: 'alice', contactName: 'Alice', stage: '稳定相处', status: '沟通顺畅', goal: '多一点相处时间', note: '尊重各自安排' }] });
    if (url === '/api/contacts/Alice' && delay) return new Promise(resolve => { delayed = () => resolve(Response.json({ name: 'Alice', messages: 999 })); });
    if (url.includes('/messages')) return Response.json({ messages: url.includes('Alice') ? [{ name: 'Alice', ts: '2026-11-14 18:20', content: '周末一起看展' }] : [] });
    if (url.startsWith('/api/contacts/')) return Response.json({ name: url.endsWith('Alice') ? 'Alice' : 'Bob', messages: url.endsWith('Alice') ? 2 : 0 });
    throw new Error('Unexpected endpoint: ' + url);
  };
  context.after(() => Object.assign(global, previous));
  const { mount } = await import(pathToFileURL(path.resolve(__dirname, '../dashboard/src/views/romance-relationships.mjs')).href);
  const view = mount(root, { navigate: (...args) => routes.push(args) });
  const button = text => root.all().find(element => element.tag === 'button' && element.textContent.includes(text));
  return { root, view, routes, button, delay() { delay = true; }, resolve() { delayed(); } };
}

test('unified relationship board selects the primary contact, searches remarks and opens the matching coach', async context => {
  const { root, view, routes, button } = await fixture(context);
  await view.show();
  assert.match(root.textContent, /沟通顺畅/);
  assert.match(root.textContent, /周末一起看展/);
  assert.match(root.textContent, /尊重各自安排/);
  await button('帮我想想怎么回复').click();
  assert.deepEqual(routes.at(-1), ['romance-coach', { relationshipId: 'alice', type: 'reply' }]);
  const search = root.all().find(element => element.attributes['aria-label'] === '搜索联系人');
  search.value = '小夏';
  search.listeners.input();
  const list = root.all().find(element => element.attributes['aria-label'] === '联系人列表');
  assert.match(list.textContent, /小夏/);
  assert.doesNotMatch(list.textContent, /Bob/);
  view.hide();
});

test('changing contact rejects stale board responses and leaves unlinked contacts accessible', async context => {
  const fixtureState = await fixture(context);
  const { root, view, button } = fixtureState;
  await view.show();
  fixtureState.delay();
  await button('小夏').click();
  await settle();
  await button('Bob').click();
  await settle();
  fixtureState.resolve();
  await settle();
  const main = root.all().find(element => element.className === 'relationship-main');
  assert.match(main.textContent, /Bob/);
  assert.match(main.textContent, /建立关系档案/);
  assert.doesNotMatch(main.textContent, /999|周末一起看展|沟通顺畅/);
  view.hide();
});
