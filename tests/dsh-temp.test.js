'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { windowsDshTemp } = require('../core/agent/dsh-temp');
test('低完整性启动时跳过不能建子目录的 Temp，使用 LocalLow 专用目录', () => {
  const env = { USERPROFILE: 'C:\\Users\\Tester', TEMP: 'C:\\temp' };
  const attempts = [];
  const selected = windowsDshTemp(env, ['C:\\work'], dir => { attempts.push(dir); if (dir === env.TEMP) throw Object.assign(new Error(), {code:'EPERM'}); });
  assert.deepEqual(attempts, [env.TEMP, 'C:\\Users\\Tester\\AppData\\LocalLow\\TinyPelican\\dsh-temp']);
  assert.equal(selected, attempts[1]);
  assert.throws(() => windowsDshTemp(env, ['C:\\work'], () => {throw Error('EPERM')}), /EPERM/);
});
const roots = ['C:\\work', 'D:\\data'];
test('保留工作区之外的系统临时目录（包括同前缀的同级目录）', () => {
  assert.equal(windowsDshTemp({ TEMP: 'C:\\work-temp' }, roots, () => {}), 'C:\\work-temp');
});
test('工作区与数据目录均不作为 Windows 沙箱临时目录', () => {
  assert.equal(windowsDshTemp({ TEMP: 'c:\\WORK\\tmp', TMP: roots[1], LOCALAPPDATA: 'C:\\local' }, roots, () => {}), 'C:\\local\\Temp');
  assert.throws(() => windowsDshTemp({ TEMP: roots[0], TMP: 'tmp' }, roots, () => {}), /临时目录/);
});
