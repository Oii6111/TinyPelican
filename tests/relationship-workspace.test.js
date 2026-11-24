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
  focus() {}
  remove() { this.removed = true; }
  get options() { return this.children.filter(child => child instanceof Element && child.tag === 'option'); }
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
    if (url === '/api/contacts') return Response.json([{ name: 'Alice', remark: '小夏', kind: 'contact', messages: 2 }, { name: 'Bob', kind: 'contact', messages: 0 }]);
    if (url === '/api/romance/relationships') return Response.json({ primaryId: 'alice', relationships: [{ id: 'alice', contactName: 'Alice', stage: '稳定相处', status: '沟通顺畅', goal: '多一点相处时间', note: '尊重各自安排' }] });
  if (url === '/api/romance/groups') return Response.json({ groups: [] });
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
  const list = root.all().find(element => element.attributes['aria-label'] === '对象列表');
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

test('群聊分区：切到群聊能看到群与人数，点成员跳回那个人的档案', async context => {
  const previous = { document: global.document, fetch: global.fetch };
  const root = new Element('section');
  let groupsFetched = false;
  global.document = { createElement: tag => new Element(tag), createTextNode: text => ({ nodeType: 3, textContent: text }) };
  global.fetch = async url => {
    if (url === '/api/contacts') return Response.json([{ name: '张三', kind: 'contact', messages: 1, remark: '' }]);
    if (url === '/api/romance/relationships') return Response.json({ primaryId: '', relationships: [] });
    if (url === '/api/romance/groups') {
      groupsFetched = true;
      return Response.json({ groups: [{ name: '张三、李四、王五', kind: 'group', messages: 12, memberCount: 3, lastMessageAt: '2026-11-21 09:00' }] });
    }
    if (url === '/api/romance/groups/' + encodeURIComponent('张三、李四、王五')) return Response.json({
      name: '张三、李四、王五', messages: 12, memberCount: 3,
      // 老张已经是联系人：点它应该直接打开档案（未被加的成员是另一条路径）
      members: [{ id: 1, name: '张三', displayName: '老张', kind: 'contact' }, { id: 2, name: '李四', displayName: '李四', kind: 'member' }],
      recentMessages: [{ name: '张三', ts: '2026-11-21 09:00', content: '几点集合' }],
      relationship: null
    });
    if (url.includes('/messages')) return Response.json({ messages: [] });
    if (url.startsWith('/api/contacts/')) return Response.json({ name: '张三', kind: 'contact', messages: 1 });
    throw new Error('Unexpected endpoint: ' + url);
  };
  context.after(() => Object.assign(global, previous));
  const { mount } = await import(pathToFileURL(path.resolve(__dirname, '../dashboard/src/views/romance-relationships.mjs')).href);
  const view = mount(root, { navigate: () => {} });
  await view.show();
  assert.ok(groupsFetched, '应该请求群聊列表');

  const modeButton = root.all().find(element => element.tag === 'button'
    && element.attributes['aria-pressed'] !== undefined && element.textContent.includes('群聊'));
  assert.ok(modeButton, '应该有群聊切换按钮');
  await modeButton.click();
  await settle();

  assert.match(root.textContent, /张三、李四、王五/);
  assert.match(root.textContent, /3 人/);
  const memberButton = root.all().find(element => element.tag === 'button' && element.textContent.includes('老张'));
  assert.ok(memberButton, '群成员应该显示群昵称');
  await memberButton.click();
  await settle();
  assert.match(root.textContent, /张三/);
  view.hide();
});

test('群聊不是「人」：没有群档案按钮，关系编辑框也不把群当备选', async context => {
  const previous = { document: global.document, fetch: global.fetch };
  const root = new Element('section');
  global.document = {
    createElement: tag => new Element(tag),
    createTextNode: text => ({ nodeType: 3, textContent: text }),
    body: new Element('body')
  };
  const groupName = '张三、李四、王五';
  global.fetch = async url => {
    if (url === '/api/contacts') return Response.json([{ name: '张三', kind: 'contact', messages: 1, remark: '' }]);
    if (url === '/api/romance/relationships') return Response.json({ primaryId: '', relationships: [] });
    if (url === '/api/romance/groups') return Response.json({ groups: [{ name: groupName, kind: 'group', messages: 12, memberCount: 3 }] });
    if (url === '/api/romance/groups/' + encodeURIComponent(groupName)) return Response.json({
      name: groupName, messages: 12, memberCount: 3,
      members: [{ id: 1, name: '张三', displayName: '老张', kind: 'contact' }, { id: 2, name: '李四', displayName: '李四', kind: 'member' }],
      recentMessages: []
    });
    if (url.includes('/messages')) return Response.json({ messages: [] });
    if (url.startsWith('/api/contacts/')) return Response.json({ name: '张三', kind: 'contact', messages: 1 });
    throw new Error('Unexpected endpoint: ' + url);
  };
  context.after(() => Object.assign(global, previous));
  const { mount } = await import(pathToFileURL(path.resolve(__dirname, '../dashboard/src/views/romance-relationships.mjs')).href);
  const view = mount(root, { navigate: () => {} });
  await view.show();

  const modeButton = label => root.all().find(element => element.tag === 'button'
    && element.attributes['aria-pressed'] !== undefined && element.textContent.includes(label));

  // 群详情：可以说成员、说消息，但不再有「群档案」
  await modeButton('群聊').click();
  await settle();
  assert.match(root.textContent, /已加为联系人/, '群详情应该说明谁已经加为联系人');
  assert.doesNotMatch(root.textContent, /群档案|为这个群建立档案|编辑群档案/);
  assert.doesNotMatch(root.textContent, /群也可以有自己的目标/);

  // 关系编辑框：下拉里只有真人 + 新建联系人，群不能当备选
  await modeButton('联系人').click();
  await settle();
  const create = root.all().find(element => element.tag === 'button' && element.className === 'btn btn-sm' && element.textContent === '建立关系档案');
  await create.click();
  const select = global.document.body.all().find(element => element.attributes['aria-label'] === '关联对象');
  assert.ok(select, '应该出现「关联对象」下拉');
  const labels = select.options.map(option => option.textContent);
  assert.deepEqual(labels, ['张三', '＋ 新建联系人']);
  assert.doesNotMatch(labels.join('|'), /【群】/);
  view.hide();
});
