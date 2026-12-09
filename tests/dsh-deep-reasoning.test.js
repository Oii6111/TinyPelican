'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

async function installHook(resolveModelInfo) {
  const { apply } = await import('../agent/dsh-plugins/deep-reply-reasoning.mjs');
  let hook;
  apply({
    llm: { resolveModelInfo },
    on(event, handler, options) {
      assert.equal(event, 'agent/request');
      assert.equal(options.prepend, true, 'run after the normal model selection has resolved');
      hook = handler;
    }
  });
  return hook;
}

const signal = new AbortController().signal;
const efforts = (...values) => ({ reasoning: { efforts: values.map(id => ({ id })), defaultEffort: values[0] } });

test('deep reply chooses high reasoning using the selected model capability', async () => {
  const request = Object.freeze({ provider: 'configured-deepseek', model: 'selected-model', maxTokens: 300, reasoningEffort: 'off' });
  const hook = await installHook(async (provider, model, receivedSignal) => {
    assert.equal(provider, request.provider);
    assert.equal(model, request.model);
    assert.equal(receivedSignal, signal);
    return efforts('off', 'high', 'max');
  });
  const configured = await hook({ signal }, async () => request);
  assert.deepEqual(configured, { ...request, reasoningEffort: 'high' });
  const preferred = { ...request, reasoningEffort: 'max' };
  assert.equal(await hook({ signal }, async () => preferred), preferred);
});

test('falls back to the strongest declared option and leaves unavailable reasoning untouched', async () => {
  const request = { provider: 'configured', model: 'selected' };
  for (const metadata of [{}, efforts('off'), efforts('none'), efforts('disabled')]) {
    const hook = await installHook(async () => metadata);
    assert.equal(await hook({ signal }, async () => request), request);
  }
  const custom = await installHook(async () => efforts('off', 'adaptive'));
  assert.deepEqual(await custom({ signal }, async () => request), { ...request, reasoningEffort: 'adaptive' });
  const rejected = await installHook(async () => { throw new Error('model metadata unavailable'); });
  assert.equal(await rejected({ signal }, async () => request), request);
});
