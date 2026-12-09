// 联系人显示名：remark（备注）优先，没有备注才回退 name（微信昵称）。
// 关注点：一个规则两处实现——core/lib/display-name.js（CJS）与 dashboard/src/display-name.mjs（ESM）语义必须一致。
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const backend = require('../core/lib/display-name');

// 用动态 import 读前端那份 ESM，避免给项目加 "type": "module"。
async function loadFrontend() {
  return import('../dashboard/src/display-name.mjs');
}

test('有备注时优先返回备注', () => {
  assert.strictEqual(backend.displayName({ name: '๓樱凌๓', remark: '阮嘉奕' }), '阮嘉奕');
});

test('没有备注时回退 name', () => {
  assert.strictEqual(backend.displayName({ name: '林夏' }), '林夏');
  assert.strictEqual(backend.displayName({ name: '林夏', remark: '' }), '林夏');
  assert.strictEqual(backend.displayName({ name: '林夏', remark: null }), '林夏');
  assert.strictEqual(backend.displayName({ name: '林夏', remark: undefined }), '林夏');
});

test('remark 是空白字符串时回退 name', () => {
  assert.strictEqual(backend.displayName({ name: '林夏', remark: '   ' }), '林夏');
  assert.strictEqual(backend.displayName({ name: '林夏', remark: '\n\t ' }), '林夏');
  // 非字符串的 remark 先转字符串再判断
  assert.strictEqual(backend.displayName({ name: '林夏', remark: 0 }), '0');
});

test('remark 首尾空格被 trim', () => {
  assert.strictEqual(backend.displayName({ name: '๓樱凌๓', remark: '  阮嘉奕  ' }), '阮嘉奕');
  assert.strictEqual(backend.displayName({ name: '  林夏  ' }), '林夏');
});

test('name 与 remark 都空时返回空字符串', () => {
  assert.strictEqual(backend.displayName({ name: '', remark: '' }), '');
  assert.strictEqual(backend.displayName({}), '');
  assert.strictEqual(backend.displayName(null), '');
  assert.strictEqual(backend.displayName(undefined), '');
});

test('入参是纯字符串时直接透传', () => {
  assert.strictEqual(backend.displayName('林夏'), '林夏');
  assert.strictEqual(backend.displayName(''), '');
});

test('displayLabel 默认等同于 displayName', () => {
  assert.strictEqual(backend.displayLabel({ name: '๓樱凌๓', remark: '阮嘉奕' }), '阮嘉奕');
  assert.strictEqual(backend.displayLabel({ name: '林夏' }, { withName: false }), '林夏');
});

test('displayLabel 在 withName 时拼出「备注 · 昵称」', () => {
  assert.strictEqual(backend.displayLabel({ name: '๓樱凌๓', remark: '阮嘉奕' }, { withName: true }), '阮嘉奕 · ๓樱凌๓');
});

test('displayLabel 在 remark 与 name 相同时不重复拼接', () => {
  assert.strictEqual(backend.displayLabel({ name: '林夏', remark: '林夏' }, { withName: true }), '林夏');
  // trim 之后相同也算相同
  assert.strictEqual(backend.displayLabel({ name: '林夏', remark: ' 林夏 ' }, { withName: true }), '林夏');
});

test('displayLabel 在没有备注时不补昵称（避免「林夏 · 林夏」）', () => {
  assert.strictEqual(backend.displayLabel({ name: '林夏' }, { withName: true }), '林夏');
});

test('前端 ESM 版与后端 CJS 版语义完全一致', async () => {
  const frontend = await loadFrontend();
  assert.equal(typeof frontend.displayName, 'function');
  assert.equal(typeof frontend.displayLabel, 'function');

  const cases = [
    { name: '๓樱凌๓', remark: '阮嘉奕' },
    { name: '林夏' },
    { name: '林夏', remark: '   ' },
    { name: '๓樱凌๓', remark: '  阮嘉奕  ' },
    { name: '', remark: '' },
    {},
    { name: '林夏', remark: '林夏' },
    { name: '林夏', remark: ' 林夏 ' },
    null,
    undefined
  ];
  for (const c of cases) {
    const tag = JSON.stringify(c) || String(c);
    assert.strictEqual(frontend.displayName(c), backend.displayName(c), tag);
    for (const options of [undefined, { withName: true }, { withName: false }]) {
      assert.strictEqual(
        frontend.displayLabel(c, options),
        backend.displayLabel(c, options),
        `${tag} / ${JSON.stringify(options)}`
      );
    }
  }
  assert.strictEqual(frontend.displayName('林夏'), '林夏');
  assert.strictEqual(frontend.displayLabel({ name: '๓樱凌๓', remark: '阮嘉奕' }, { withName: true }), '阮嘉奕 · ๓樱凌๓');
  assert.strictEqual(frontend.displayLabel({ name: '林夏', remark: '林夏' }, { withName: true }), '林夏');
});
