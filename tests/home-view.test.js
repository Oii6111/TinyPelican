'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

class Node {
  // hidden 是 DOM 的 IDL 属性：真实元素默认是 false，替身也保持一致，断言才能用严格相等。
  constructor(tag) { this.tag = tag; this.nodeType = 1; this.children = []; this.attrs = {}; this.listeners = {}; this.hidden = false; }
  setAttribute(key, value) { this.attrs[key] = value; if (key === 'hidden') this.hidden = true; }
  addEventListener(type, handler) { this.listeners[type] = handler; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  all() { return [this, ...this.children.filter(child => child instanceof Node).flatMap(child => child.all())]; }
}

// 概览的三个接口是首页自己发起的，不在 loadContacts 的 await 链上：等几个宏任务再断言。
async function settle(times = 20) {
  for (let i = 0; i < times; i += 1) await new Promise(resolve => setImmediate(resolve));
}

// 联系人的最近聊天时间用相对当下的时间戳，断言才不随运行日期变化。
const THREE_DAYS_AGO = new Date(Date.now() - 3 * 86400000).toISOString();
const FRIEND = { name: '朋友', kind: 'contact', messages: 3, updatedAt: THREE_DAYS_AGO };

function harness({ contacts = [] } = {}) {
  const previous = { document: global.document, fetch: global.fetch, setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
  const timers = new Map();
  global.setTimeout = (fn, delay) => { const id = Symbol(); timers.set(id, { fn, delay }); return id; };
  global.clearTimeout = id => timers.delete(id);
  global.document = { createElement: tag => new Node(tag), createTextNode: textContent => ({ nodeType: 3, textContent }) };
  let people = contacts;
  global.fetch = async url => {
    if (url === '/api/contacts') return Response.json(people);
    if (url === '/api/settings') return Response.json({ selfNicknames: [], capture: { enabled: false } });
    if (url === '/api/schedules?status=open') return Response.json([]);
    if (url === '/api/daily-actions') return Response.json({ contacts: [] });
    if (url === '/api/intents?status=pending_confirm') return Response.json([{ id: 'i1', status: 'pending_confirm' }, { id: 'i2', status: 'pending_confirm' }]);
    if (url === '/api/tasks?status=open') return Response.json([{ id: 't1', type: 'todo', status: 'open' }, { id: 't2', type: 'reminder', status: 'open' }]);
    if (url === '/api/status') return Response.json({ unread: { count: 2 } });
    throw Error(`Unexpected request ${url}`);
  };
  return {
    timers,
    setContacts: next => { people = next; },
    restore: () => Object.assign(global, previous)
  };
}

test('first capture reveals the dashboard without replacing the nickname input', async t => {
  const { timers, setContacts, restore } = harness();
  let view;
  t.after(() => { view?.hide(); restore(); });
  const { mount } = await import('../dashboard/src/views/home.mjs');
  const root = new Node('section');
  const reached = [];
  view = mount(root, { navigate: (id, params) => reached.push([id, params]) });
  await view.show();
  const dashboard = root.all().find(node => node.className === 'home-content');
  const findNickname = () => root.all().find(node => node.attrs['aria-label'] === '我的微信昵称');
  const find = className => root.all().find(node => String(node.className || '').split(' ').includes(className));
  const nickname = findNickname();
  assert.equal(dashboard.hidden, true);
  // 首次使用：引导卡展开、导入设置直接可见，今日行动和概览都不占屏
  assert.equal(find('home-guide').className, 'home-guide is-onboarding');
  assert.equal(find('home-capture').hidden, false);
  assert.equal(find('home-actions').hidden, true);
  assert.equal(find('home-pills').hidden, true);
  assert.ok(nickname);
  nickname.value = '昵称草稿';
  const poll = () => [...timers.values()].find(timer => timer.delay === 2400);
  await poll().fn();
  assert.equal(findNickname(), nickname);
  assert.equal(nickname.value, '昵称草稿');
  setContacts([FRIEND]);
  await poll().fn();
  assert.equal(dashboard.hidden, false);
  assert.equal(find('home-guide').className, 'home-guide');
  assert.equal(find('home-capture').hidden, false);
  assert.equal(find('home-capture-toggle').attrs['aria-expanded'], 'true');
  assert.equal(find('home-actions').hidden, false);
  assert.equal(root.all().some(node => node.attrs['aria-label'] === '全部联系人'), false);
  for (const feature of ['归档聊天', '生成画像', '关系概览', '识别待办', '安排日程', '主动提醒', '今日行动', '起草回复']) {
    assert.ok(root.all().find(node => node.textContent === feature), `缺少核心功能标签：${feature}`);
  }
  // 最近联系：点名字进联系人资料，点「想回复」带联系人进对话
  const recent = find('home-recent-name');
  assert.equal(recent.children[0].textContent, '朋友');
  assert.equal(recent.children[1].textContent, '3 条消息 · 3 天前');
  recent.listeners.click();
  root.all().find(node => node.textContent === '想回复').listeners.click();
  assert.deepEqual(reached, [['contacts', { contactName: '朋友' }], ['chat', { contactName: '朋友', type: 'reply' }]]);
  // 概览：待确认 2 条、待办 1 条（提醒不算）、未读 2 条
  await settle();
  const pills = root.all().filter(node => node.attrs['data-pill']);
  assert.deepEqual(pills.map(node => node.attrs['data-pill']), ['pending', 'todo', 'unread']);
  assert.deepEqual(pills.map(node => node.children[1].textContent), ['2', '1', '2']);
  assert.equal(find('home-pills').hidden, false);
  // 概览胶囊各去各的地方：待确认直接落到「待确认意图」标签页
  for (const node of pills) node.listeners.click();
  assert.deepEqual(reached.slice(2), [
    ['schedule-dashboard', { tab: 'pending' }],
    ['schedule-dashboard', { tab: 'tasks' }],
    ['chat', undefined]
  ]);
  // 快捷工具仍然先选联系人再选动作
  assert.equal(find('select').children[0].attrs.value, '朋友');
  assert.equal(root.all().filter(node => node.className === 'home-tool').length, 3);
  assert.equal(findNickname(), nickname);
  setContacts([]);
  view.hide();
  await view.show();
  assert.ok(poll());
  view.hide();
  assert.equal(poll(), undefined);
});

test('capture settings are expanded by default and collapse on demand', async t => {
  const { restore } = harness({ contacts: [FRIEND] });
  let view;
  t.after(() => { view?.hide(); restore(); });
  const { mount } = await import('../dashboard/src/views/home.mjs');
  const root = new Node('section');
  view = mount(root, { navigate() {} });
  await view.show();
  const find = className => root.all().find(node => String(node.className || '').split(' ').includes(className));
  const toggle = find('home-capture-toggle');
  assert.equal(find('home-capture').hidden, false);
  assert.equal(toggle.attrs['aria-expanded'], 'true');
  assert.equal(toggle.textContent, '收起设置');
  toggle.listeners.click();
  assert.equal(find('home-capture').hidden, true);
  assert.equal(toggle.attrs['aria-expanded'], 'false');
  assert.equal(toggle.textContent, '导入设置');
  // 手动收起后，昵称输入框还是同一个节点
  assert.ok(root.all().find(node => node.attrs['aria-label'] === '我的微信昵称'));
  toggle.listeners.click();
  assert.equal(find('home-capture').hidden, false);
});

test('homepage date and time helpers read naturally in Chinese', async () => {
  const { dayText, lastSeenText, greetingFor, parseTime } = await import('../dashboard/src/views/home.mjs');
  const now = new Date(2026, 11, 9, 10, 0, 0);
  assert.equal(dayText(new Date(2026, 11, 9, 15, 0), now), '今天');
  assert.equal(dayText(new Date(2026, 11, 10, 20, 0), now), '明天');
  assert.equal(dayText(new Date(2026, 11, 11, 20, 0), now), '后天');
  assert.equal(dayText(new Date(2026, 11, 12, 20, 0), now), '周六');
  assert.equal(dayText(new Date(2026, 11, 20, 20, 0), now), '12月20日');
  assert.equal(lastSeenText('2026-12-09 09:12', now), '今天 09:12');
  assert.equal(lastSeenText('2026-12-8 21:40', now), '昨天 21:40');
  assert.equal(lastSeenText('2026-12-06 18:05:00', now), '3 天前');
  assert.equal(lastSeenText('2026-11-20 10:00:00', now), '11月20日');
  assert.equal(lastSeenText('', now), '');
  assert.equal(greetingFor(new Date(2026, 11, 9, 2)), '夜深了');
  assert.equal(greetingFor(new Date(2026, 11, 9, 8)), '早上好');
  assert.equal(greetingFor(new Date(2026, 11, 9, 13)), '中午好');
  assert.equal(greetingFor(new Date(2026, 11, 9, 20)), '晚上好');
  assert.equal(parseTime('2026-12-6 8:05:00').getHours(), 8);
  assert.equal(parseTime('not a date'), null);
});
