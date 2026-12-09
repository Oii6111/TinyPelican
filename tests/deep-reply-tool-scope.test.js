'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('deep reply native tools retain only the two reference lookups', async () => {
  const { apply } = await import('../core/agent/deep-reply-tool-scope.mjs');
  const scope = {};
  apply({ tools: {
    presentAs(mode) { scope.mode = mode; },
    schemas: () => ['search_meme_wiki', 'edit_calendar', 'run_code'].map(name => ({ name })),
    restrict(filter) { scope.filter = filter; },
    guard(guard) { scope.guard = guard; }
  } }, { allow: ['read_reply_contact', 'search_meme_wiki'] });
  assert.equal(scope.mode, 'native');
  assert.deepEqual(scope.filter, { deny: ['edit_calendar'] });
  assert.equal(scope.guard({ name: 'read_reply_contact' }), undefined);
  assert.equal(scope.guard({ name: 'search_meme_wiki' }), undefined);
  assert.match(scope.guard({ name: 'late_installed_write_tool' }), /只能查阅/);
});
