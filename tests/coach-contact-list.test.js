'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('coach lists every contact and refreshes context when switching or reselecting', async () => {
  const prepared = [];
  const opened = [];
  const contacts = [{ name: '小雨', label: '小雨' }, { name: '小夏', label: '夏夏' }];
  const window = {
    location: { origin: 'http://localhost', href: 'http://localhost/dsh/' },
    addEventListener() {},
    fetch: async (url, options) => {
      if (url.endsWith('/webui')) throw new Error('contact switching must not relaunch DSH');
      if (url.endsWith('/contacts')) return { ok: true, json: async () => ({ contacts }) };
      const { contactName } = JSON.parse(options.body);
      prepared.push(contactName);
      return { ok: true, json: async () => ({ path: contactName, title: contactName }) };
    }
  };
  window.parent = window;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../dashboard/src/dsh-embed.js'), 'utf8'), {
    window, location: window.location, URL, Request,
    XMLHttpRequest: class { open() {} }
  });
  const bridge = window.__TP_EMBED__;
  bridge.bindCoachWorkspace({ startSession() {}, openWorkspace: async id => opened.push(id) }, {
    create: async ({ path: directory }) => ({ workspaceId: directory, title: directory }),
    rename: async () => {}
  });
  await new Promise(setImmediate);
  const React = {
    useSyncExternalStore: (subscribe, snapshot) => snapshot(),
    useMemo: callback => callback(), useCallback: callback => callback,
    createElement: (tag, props, ...children) => ({ tag, props: props || {}, children: children.flat(Infinity) })
  };
  const Browser = bridge.wrapContactBrowser('native-browser', React);
  const render = () => Browser({
    useWorkspaces: selector => selector({ items: [{ workspaceId: '小雨', sessionIds: ['rain'] }] }),
    useSessions: selector => selector({ ids: ['rain'], byId: { rain: {} } }),
    searchSessions() {}, t: key => key
  });
  const flatten = element => !element || typeof element !== 'object' ? [] : [element, ...element.children.flatMap(flatten)];
  let elements = flatten(render());
  assert.equal(elements.some(element => element.tag === 'select'), false);
  assert.equal(elements.filter(element => element.props.role === 'option').length, 2);
  assert.equal(prepared.length, 0);
  for (const name of ['小雨', '小夏', '小雨']) {
    elements = flatten(render());
    await elements.find(element => element.props.key === name).props.onClick();
  }
  assert.deepEqual(prepared, ['小雨', '小夏', '小雨']);
  assert.deepEqual(opened, prepared);
  elements = flatten(render());
  assert.equal(elements.find(element => element.props.key === '小雨').props['aria-selected'], true);
  const nativeBrowser = elements.find(element => element.tag === 'native-browser');
  assert.equal(nativeBrowser.props.t('section.workspaces'), '咨询记录');
});

test('opening an action session selects its contact without creating a blank session or changing drafts', async () => {
  const opened = [];
  let refreshed = false;
  const prepared = [];
  const window = {
    location: { origin: 'http://localhost', href: 'http://localhost/dsh/' }, addEventListener() {},
    fetch: async (url, options) => {
      if (url.endsWith('/webui')) return { ok: true, json: async () => ({ url: 'http://localhost/dsh/' }) };
      if (url.endsWith('/contacts')) return { ok: true, json: async () => ({ contacts: [{ name: '小雨', label: '小雨' }] }) };
      prepared.push(JSON.parse(options.body).contactName);
      return { ok: true, json: async () => ({ path: 'rain', title: '小雨' }) };
    }
  };
  window.parent = window;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../dashboard/src/dsh-embed.js'), 'utf8'), {
    window, location: window.location, URL, Request, XMLHttpRequest: class { open() {} }
  });
  const bridge = window.__TP_EMBED__;
  bridge.bindCoachWorkspace({
    startSession() { throw new Error('must not start blank session'); },
    openWorkspace() { throw new Error('must not open blank workspace'); },
    openSession: id => { assert.equal(refreshed, true); opened.push(id); }
  }, {
    create: async () => ({ workspaceId: 'rain', title: '小雨', sessionIds: ['plan-session'] }),
    rename: async () => {}
  }, {
    refresh: async () => { await new Promise(setImmediate); refreshed = true; },
    list: { getSnapshot: () => ({ byId: refreshed ? { 'plan-session': { workspaceId: 'rain' } } : {} }) }
  });
  assert.equal(await bridge.openCoachSession('小雨', 'plan-session'), true);
  assert.deepEqual(opened, ['plan-session']);
  assert.deepEqual(prepared, ['小雨']);
  assert.equal(await bridge.openCoachSession('小雨', 'unrelated-session'), false);
  assert.equal(opened.length, 1);
  const preparedCount = prepared.length;
  assert.equal(await bridge.openCoachSession('小雨', 'plan-session', 'rain'), true);
  assert.equal(prepared.length, preparedCount);
  assert.deepEqual(opened, ['plan-session', 'plan-session']);
  assert.equal(await bridge.openCoachSession('小雨', 'plan-session', 'other'), false);
  assert.equal(opened.length, 2);
});

test('opening a created plan session tolerates a session record without workspaceId', async () => {
  const opened = [];
  const window = {
    location: { origin: 'http://localhost', href: 'http://localhost/dsh/' }, addEventListener() {},
    fetch: async (url, options) => {
      if (url.endsWith('/contacts')) return { ok: true, json: async () => ({ contacts: [{ name: '小雨', label: '小雨' }] }) };
      return { ok: true, json: async () => ({ path: 'rain', title: '小雨' }) };
    }
  };
  window.parent = window;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../dashboard/src/dsh-embed.js'), 'utf8'), {
    window, location: window.location, URL, Request, XMLHttpRequest: class { open() {} }
  });
  const bridge = window.__TP_EMBED__;
  bridge.bindCoachWorkspace({ startSession() {}, openSession: id => opened.push(id) }, {
    create: async () => ({ workspaceId: 'rain', title: '小雨' }), rename: async () => {},
    refresh: async () => {}, list: { getSnapshot: () => ({ items: [{ workspaceId: 'rain', sessionIds: [] }] }) }
  }, {
    refresh: async () => {}, list: { getSnapshot: () => ({ byId: { 'plan-session': {} } }) }
  });
  assert.equal(await bridge.openCoachSession('小雨', 'plan-session', 'rain'), true);
  assert.deepEqual(opened, ['plan-session']);
});
