'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const entry = path.resolve(__dirname, '../agent/dsh-plugins/dsh-memewiki/lib/index.js');

test('deep reply meme tool uses the real local dictionary, including upstream aliases', async () => {
  const plugin = await import(pathToFileURL(entry).href);
  const tools = [];
  plugin.apply({ tools: { register: definition => tools.push(definition) } });
  assert.deepEqual(plugin.inject, ['tools']);
  assert.deepEqual(tools.map(tool => tool.name), ['search_meme_wiki']);
  const lookup = tools[0].execute;
  assert.match(await lookup({ query: '去码头整点薯条' }), /^\[梗百科\] 去码头整点薯条/);
  const alias = await lookup({ query: 'kskbl' });
  assert.match(alias, /^\[梗百科\] 康神开播了/);
  assert.doesNotMatch(alias, /相近词条/);
  assert.match(await lookup({ query: '谢谢' }), /相近词条/);
  assert.match(await lookup({ query: '去码头整点薯条是什么梗' }), /^\[梗百科\] 去码头整点薯条/);
  const unknown = 'test-unknown-4dfb842da423';
  const miss = await lookup({ query: unknown });
  assert.match(miss, /本地词库未查到/);
  assert.ok(!miss.includes(unknown), 'unknown terms must not be echoed');
  assert.match(await lookup({ query: 'x'.repeat(65) }), /待查询的短词/);
});
