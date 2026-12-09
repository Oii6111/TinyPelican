'use strict';

const fs = require('node:fs');
const path = require('node:path');
const dshWeb = require('./dsh-web-client');
const { DEEP_REPLY_PRESET_ID } = require('./system-prompt');
const { getPaths } = require('../lib/paths');
const { displayName } = require('../lib/display-name');
const { log } = require('../lib/log');

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_TIMEOUT_MS = 600000;
const contactSessions = new Map();
const timeoutMessage = 'DSH 深度回复超时，请稍后重试。';

function identityFor({ contactId, contact }) {
  const id = contactId == null ? '' : String(contactId).trim();
  const name = String(contact || '').trim();
  if (id) return { key: `id:${id}`, name: name || id };
  return { key: `name:${name}`, name };
}

function sessionIdForContact({ contactId, contact }) {
  const identity = identityFor({ contactId, contact });
  if (!identity.name) return '';
  // The host's contact IDs are local to the installation's data directory.
  // Hash both so even a manually shared DSH_HOME cannot mix contact histories.
  let dataDirectory = path.resolve(getPaths().dataDir);
  try {
    // A junction or different spelling of the same Windows path shares one DB.
    dataDirectory = fs.realpathSync.native(dataDirectory);
  } catch {}
  if (process.platform === 'win32') dataDirectory = dataDirectory.toLowerCase();
  return dshWeb.conversationSessionId(`${DEEP_REPLY_PRESET_ID}:${identity.key}`, dataDirectory, 'deep-reply');
}

function contactTitle(name, remark) {
  const clean = displayName({ name, remark }).replace(/[\r\n\0\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `深度回复 · ${Array.from(clean).slice(0, 72).join('')}`;
}

function requestTimeout(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(MAX_TIMEOUT_MS, Math.floor(number)) : DEFAULT_TIMEOUT_MS;
}

async function askDeepReply({ contact, contactId = '', remark = '', prompt, timeoutMs, isCurrent = () => true } = {}) {
  const identity = identityFor({ contactId, contact });
  const text = String(prompt || '').trim();
  if (!identity.name) return { ok: false, error: '请选择联系人。' };
  if (!text) return { ok: false, error: '深度回复内容不能为空。' };
  const sessionId = sessionIdForContact({ contactId, contact });
  let state = contactSessions.get(sessionId);
  if (!state) {
    state = { revision: 0, tail: Promise.resolve() };
    contactSessions.set(sessionId, state);
  }
  const revision = ++state.revision;
  const current = () => state.revision === revision && isCurrent();
  const stale = { ok: false, stale: true, sessionId };
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ ok: false, error: timeoutMessage, sessionId });
    }, requestTimeout(timeoutMs));
  });

  // DSH conversations are user-visible and can contain manual turns. Never use
  // session/cancel here, which would stop the user's turn as well as ours.
  const work = state.tail.then(async () => {
    try {
      if (!current()) return stale;
      signal.throwIfAborted();
      const workspace = await dshWeb.initializeDefaultWorkspace({ signal });
      if (!current()) return stale;
      signal.throwIfAborted();
      if (!workspace.ok) return { ok: false, error: workspace.error, sessionId };
      const { workspaceId, path: cwd } = workspace.value;
      const ensured = await dshWeb.ensureNamedSession({ sessionId, workspaceId, cwd, agentPreset: DEEP_REPLY_PRESET_ID, signal });
      if (!current()) return stale;
      signal.throwIfAborted();
      if (!ensured.ok) return { ok: false, error: ensured.error || '无法准备联系人的 DSH 会话。', sessionId };

      if (!ensured.value.title) {
        const renamed = await dshWeb.renameSession({ sessionId, title: contactTitle(identity.name, remark), signal });
        if (!renamed.ok) log('warn', 'deep-reply', `联系人会话命名失败：${renamed.error || '未知错误'}`);
      }
      if (!current()) return stale;
      signal.throwIfAborted();
      const result = await dshWeb.promptOwnTurn({ sessionId, text, signal });
      if (!current()) return stale;
      return { ...result, sessionId };
    } catch (error) {
      if (signal.aborted) return { ok: false, error: timeoutMessage, sessionId };
      const message = String(error?.message || error || '未知错误');
      log('error', 'deep-reply', message);
      return { ok: false, error: message, sessionId };
    }
  });
  const result = Promise.race([work, timeout]);
  // If a request times out with a turn already admitted, DSH may finish it
  // later. The next request waits for its own request ID, so that reply cannot
  // be mistaken for the new one.
  const tail = result.then(() => {}, () => {});
  state.tail = tail;
  tail.then(() => {
    clearTimeout(timer);
    if (state.tail === tail) contactSessions.delete(sessionId);
  });
  return result;
}

module.exports = { askDeepReply, sessionIdForContact };
