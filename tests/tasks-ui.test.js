'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

class Element {
  constructor() {
    this.nodeType = 1;
    this.childNodes = [];
    this.attributes = {};
    this.className = '';
    this.checked = false;
    this.classList = { toggle() {} };
  }
  get textContent() { return (this.text || '') + this.childNodes.map((child) => child.textContent).join(''); }
  set textContent(value) { this.text = value; this.replaceChildren(); }
  setAttribute(name, value) {
    this.attributes[name] = value;
    if (name === 'checked') this.checked = true;
  }
  addEventListener(name, callback) { this['on' + name] = callback; }
  append(...children) { this.childNodes.push(...children); }
  replaceChildren() { this.childNodes = []; }
  findAll(predicate) {
    return [this, ...this.childNodes.flatMap((child) => child.findAll?.(predicate) || [])].filter(predicate);
  }
  querySelectorAll(selector) { return this.findAll((node) => node.className.split(' ').includes(selector.slice(1))); }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
}

test('过期日程单独展示，全选与批量删除覆盖所有匹配页', async (t) => {
  const { mount } = await import('../dashboard/src/views/tasks.mjs');
  const root = new Element();
  const now = Date.now();
  const at = (hours) => new Date(now + hours * 3600000).toISOString();
  const schedule = (id, start, end, status = 'open') => ({ id, title: id, startAt: at(start), endAt: end == null ? null : at(end), status, createdAt: at(-4) });
  const matches = Array.from({ length: 12 }, (_, i) => schedule(`匹配-${i}`, 2, 3));
  const schedules = [...matches, schedule('进行中', -1, 1), schedule('已结束', -3, -2), schedule('无结束时间', -2, null), schedule('完成日程', -2, null, 'done')];
  const requests = [];
  const confirmMessages = [];
  t.mock.method(globalThis, 'fetch', async (url, { method }) => {
    if (method === 'DELETE') {
      requests.push(decodeURIComponent(url));
      const index = schedules.findIndex((item) => item.id === decodeURIComponent(url.split('/').at(-1)));
      if (index !== -1) schedules.splice(index, 1);
      return Response.json({ ok: true });
    }
    assert.ok(['/api/schedules', '/api/tasks'].includes(url));
    return Response.json(url === '/api/tasks' ? [{ id: 'todo', title: '逾期待办', dueAt: at(-2), createdAt: at(-3), status: 'open' }] : schedules);
  });
  const oldGlobals = { window: globalThis.window, document: globalThis.document, confirm: globalThis.confirm };
  t.after(() => Object.assign(globalThis, oldGlobals));
  globalThis.window = new EventTarget();
  globalThis.document = { createElement: () => new Element(), createTextNode: (text) => ({ nodeType: 3, textContent: text }) };
  globalThis.confirm = (text) => { confirmMessages.push(text); return true; };
  mount(root);
  window.dispatchEvent(new Event('tasks:changed'));
  await new Promise(setImmediate);

  const chip = (name) => root.querySelectorAll('.chip').find((node) => node.querySelector('.chip-label').textContent === name);
  const button = (text) => root.findAll((node) => node.textContent === text && typeof node.onclick === 'function')[0];
  const header = () => root.querySelector('.task-table-head').querySelector('.task-select');
  const selectAll = (checked) => { const checkbox = header(); checkbox.checked = checked; checkbox.onchange(); };
  const list = () => root.querySelector('.task-table').textContent;

  assert.equal(chip('全部安排').querySelector('.chip-count').textContent, '14');
  assert.equal(chip('未完成').querySelector('.chip-count').textContent, '14');
  assert.match(list(), /逾期待办/);
  assert.doesNotMatch(list(), /已结束|无结束时间|完成日程/);
  button('›').onclick();
  assert.match(list(), /进行中/);
  assert.doesNotMatch(list(), /已结束|无结束时间|完成日程/);
  chip('已过期').onclick();
  assert.equal(chip('已过期').querySelector('.chip-count').textContent, '2');
  assert.match(list(), /已结束/);
  assert.match(list(), /无结束时间/);
  assert.doesNotMatch(list(), /逾期待办|进行中|完成日程/);
  chip('已完成').onclick();
  assert.match(list(), /完成日程/);
  chip('全部安排').onclick();
  const search = root.querySelector('.task-search');
  search.value = '匹配';
  search.oninput();
  selectAll(true);
  assert.equal(root.querySelector('.task-batch-count').textContent, '已选 12 项');
  button('›').onclick();
  assert.equal(header().checked, true);
  const rows = root.querySelectorAll('.task-row');
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.querySelector('.task-select').checked));
  const rowCheckbox = rows[0].querySelector('.task-select');
  rowCheckbox.checked = false;
  rowCheckbox.onchange();
  assert.equal(header().indeterminate, true);
  selectAll(true);
  selectAll(false);
  assert.equal(root.querySelector('.task-batch').hidden, true);

  selectAll(true);
  search.value = '进行中';
  search.oninput();
  assert.equal(root.querySelector('.task-batch').hidden, true);
  search.value = '匹配';
  search.oninput();
  selectAll(true);
  await button('批量删除').onclick();
  assert.deepEqual(confirmMessages, ['确定删除已选的 12 项安排？']);
  assert.deepEqual(requests.sort(), matches.map((item) => '/api/schedules/' + item.id).sort());
  assert.deepEqual(schedules.map((item) => item.id), ['进行中', '已结束', '无结束时间', '完成日程']);
  await new Promise(setImmediate);
});
