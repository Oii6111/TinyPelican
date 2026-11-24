'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { contactKey, prepareContact } = require('../core/agent/coach-workspaces');
const { transformScript } = require('../core/agent/dsh-embed');

test('contact spaces are deterministic, separate and refresh only the selected context', context => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coach-workspaces-test-'));
  context.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let message = '周末见';
  const dependencies = {
    dataDir,
    chatDb: {
      listMembers: () => [{ name: '../小夏' }, { name: '陈晨' }],
      *historyPages(name) { yield [{ id: 1, sender: name, content: message, ts: '2026-11-16' }]; },
      contactContext: name => ({ contact: name, recentMessages: [{ text: message }] })
    },
    relationships: { list: () => ({ relationships: [{ contactName: '../小夏', goal: '认真沟通' }, { contactName: '陈晨', goal: '保持联系' }] }) }
  };
  assert.equal(prepareContact('不存在', dependencies), null);
  const first = prepareContact('../小夏', dependencies);
  const second = prepareContact('陈晨', dependencies);
  assert.notEqual(first.path, second.path);
  assert.equal(path.dirname(first.path), path.join(dataDir, 'coach-workspaces'));
  assert.equal(path.basename(first.path), contactKey('../小夏'));
  message = '最新聊天';
  assert.equal(prepareContact('../小夏', dependencies).path, first.path);
  const read = directory => JSON.parse(fs.readFileSync(path.join(directory, 'contact-context.json'), 'utf8'));
  assert.equal(read(first.path).recentMessages[0].text, '最新聊天');
  assert.equal(read(second.path).recentMessages[0].text, '周末见');
  assert.equal(read(first.path).relationship.goal, '认真沟通');
  assert.equal(read(first.path).historyAccess.messageCount, 1);
  assert.deepEqual(read(first.path).historyStatistics.dailyMessageCounts, [{ date: '2026-11-16', count: 1 }]);
  assert.equal(read(first.path).profile.file, 'profile-reference.json');
  assert.ok(fs.existsSync(path.join(first.path, 'profile-reference.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(first.path, 'chat-history.jsonl'), 'utf8')).content, '最新聊天');
  assert.equal(JSON.parse(fs.readFileSync(path.join(second.path, 'chat-history.jsonl'), 'utf8')).content, '周末见');
  const instructions = fs.readFileSync(path.join(first.path, 'AGENTS.md'), 'utf8');
  assert.match(instructions, /contact-context.json/);
  assert.doesNotMatch(instructions, /最新聊天|认真沟通/);
});

test('contact adapters match installed DSH modules and produce valid scripts', () => {
  const base = path.resolve(__dirname, '../packaging/vendor/node_modules/@deepseek-ai');
  for (const name of ['workspace', 'sidebar', 'conversation']) {
    const source = fs.readFileSync(path.join(base, `dsh-client-ui-${name}/lib/client.js`), 'utf8');
    const adapted = transformScript(source);
    new vm.Script(adapted);
    if (name === 'workspace') {
      assert.match(adapted, /wrapContactBrowser\(WorkspaceBrowser, react\)/);
      assert.match(adapted, /bindCoachWorkspace\(uiWorkspace, workspaces, sessions\)/);
      assert.match(adapted, /contactPicker\(react\)/);
    }
    if (name === 'sidebar') assert.match(adapted, /!\["plugins", "schedules"\]\.includes\(panel.id\)/);
    if (name === 'conversation') assert.match(adapted, /选择联系人/);
  }
});
