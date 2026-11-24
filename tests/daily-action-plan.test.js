'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createPlanService } = require('../core/agent/daily-action-plan');

function fixture(context) {
  const db = new DatabaseSync(':memory:');
  context.after(() => db.close());
  const actions = new Map([
    ['first', { id: 'first', contactName: '小雨', relationshipId: 'rain', date: '2026-11-15', title: '轻松聊聊考试', summary: '询问考试结束后的感受', evidence: [{ messageId: 8 }] }],
    ['second', { id: 'second', contactName: '小夏', relationshipId: 'summer', date: '2026-11-15', title: '准备见面话题' }]
  ]);
  const sessions = new Map();
  const requests = [];
  const accepted = new Set();
  const created = [];
  const refreshed = [];
  const schedules = [];
  let latest = '考试已经结束';
  let loseResponse = false;
  let beforeSend = async () => {};
  const dependencies = {
    db, getAction: id => actions.get(id), strategyRules: '共享策略：尊重双方意愿。',
    relationships: { get: id => ({ id, contactName: id === 'rain' ? '小雨' : '小夏', note: '关系备注' }) },
    schedules: { listSchedules: () => schedules },
    chatDb: {
      getMember: name => ({ name }),
      contactContext: name => ({ contact: name, recentMessages: [{ id: 8, content: latest }], messageCoverage: { previewIsPartial: true } })
    },
    prepareContact(name) { refreshed.push(name); return { path: `contacts/${name}`, title: name }; },
    web: {
      launchWeb: async () => ({ ok: true }),
      sessionExists: async ({ sessionId }) => ({ ok: true, value: { exists: sessions.has(sessionId) } }),
      createWorkspaceSession: async input => {
        const sessionId = `real-session-${created.length}`;
        created.push(input);
        sessions.set(sessionId, input.cwd);
        return { ok: true, value: { sessionId, workspaceId: input.cwd } };
      },
      sessionPrompt: async request => {
        requests.push(request);
        await beforeSend();
        assert.ok(sessions.has(request.sessionId));
        accepted.add(request.sessionId + ':' + request.requestId);
        if (loseResponse) { loseResponse = false; throw new Error('response lost'); }
        return { ok: true, value: { accepted: true } };
      }
    }
  };
  return {
    db, actions, sessions, requests, created, refreshed, accepted, dependencies, schedules,
    service: createPlanService(dependencies), restart: () => createPlanService(dependencies),
    setLatest: value => { latest = value; }, loseResponse: () => { loseResponse = true; },
    beforeSend: callback => { beforeSend = callback; }
  };
}

test('action plans use actual workspace sessions and reopen without prompting again after restart', async context => {
  const state = fixture(context);
  const first = await state.service.open('first');
  assert.deepEqual(first, { contactName: '小雨', relationshipId: 'rain', sessionId: 'real-session-0', workspaceId: 'contacts/小雨' });
  assert.equal(state.created[0].cwd, 'contacts/小雨');
  assert.equal(state.requests[0].sessionId, first.sessionId);
  assert.equal(state.requests[0].recreateMissing, false);
  assert.match(state.requests[0].text, /共享策略|考试已经结束|关系备注|3–5|previewIsPartial/);
  assert.deepEqual(await state.restart().open('first'), first);
  assert.equal(state.created.length, 1);
  assert.equal(state.requests.length, 1);
  assert.deepEqual(state.refreshed, ['小雨', '小雨']);
  const second = await state.service.open('second');
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(state.created[1].cwd, 'contacts/小夏');
});

test('concurrent clicks share one plan creation and one submission', async context => {
  const state = fixture(context);
  let release;
  state.beforeSend(() => new Promise(resolve => { release = resolve; }));
  const first = state.service.open('first');
  const second = state.service.open('first');
  assert.equal(first, second);
  await new Promise(setImmediate);
  assert.equal(state.requests.length, 1);
  release();
  assert.deepEqual(await first, await second);
  assert.equal(state.created.length, 1);
});

test('uncertain submissions retain the same prompt and request id for server deduplication', async context => {
  const state = fixture(context);
  state.loseResponse();
  assert.equal((await state.service.open('first')).status, 502);
  state.setLatest('重试期间新导入的聊天');
  const result = await state.restart().open('first');
  assert.equal(result.sessionId, 'real-session-0');
  assert.equal(state.requests.length, 2);
  assert.equal(state.created.length, 1);
  assert.equal(state.requests[0].requestId, state.requests[1].requestId);
  assert.equal(state.requests[0].text, state.requests[1].text);
  assert.equal(state.accepted.size, 1);
});

test('deleted plan sessions require explicit recreation and use current context', async context => {
  const state = fixture(context);
  const first = await state.service.open('first');
  state.sessions.delete(first.sessionId);
  const missing = await state.service.open('first');
  assert.equal(missing.status, 409);
  assert.equal(missing.code, 'plan_session_missing');
  assert.equal(state.created.length, 1);
  state.setLatest('新的聊天情况');
  const recreated = await state.service.open('first', { recreate: true });
  assert.notEqual(recreated.sessionId, first.sessionId);
  assert.notEqual(state.requests[0].requestId, state.requests[1].requestId);
  assert.match(state.requests[1].text, /新的聊天情况/);
  assert.deepEqual(await state.service.open('first', { recreate: true }), recreated);
  assert.equal(state.requests.length, 2);
});

test('missing actions and uncertain session probes never create or send another plan', async context => {
  const state = fixture(context);
  assert.equal((await state.service.open('unknown')).status, 404);
  const first = await state.service.open('first');
  state.dependencies.web.sessionExists = async () => ({ ok: false, error: 'temporarily disconnected' });
  assert.equal((await state.service.open('first')).status, 502);
  assert.equal(state.created.length, 1);
  assert.equal(state.requests.length, 1);
  state.actions.delete('first');
  assert.equal((await state.service.open('first')).status, 404);
  assert.ok(state.sessions.has(first.sessionId));
});

test('first plan uses rescheduled current events and keeps its prompt frozen on subsequent opens', async context => {
  const state = fixture(context);
  state.actions.get('first').evidence = [{ type: 'schedule', scheduleId: 'date-one', timestamp: '2026-11-15T18:00:00+08:00', text: '吃饭' }];
  state.schedules.push({ id: 'date-one', title: '看展', detail: '改为下周见面', startAt: '2026-11-22T15:00:00+08:00', status: 'open', source: { contact: '小雨' } });
  const opened = await state.service.open('first');
  const prompt = state.requests[0].text;
  const payload = JSON.parse(prompt.split('\n\n').find(part => part.startsWith('{')));
  assert.equal(payload.latestSchedules.length, 1);
  assert.equal(payload.latestSchedules[0].startAt, '2026-11-22T15:00:00+08:00');
  assert.equal(payload.latestSchedules[0].title, '看展');
  assert.deepEqual(payload.scheduleEvidenceStatus, [{ scheduleId: 'date-one', state: 'open', status: 'open', changed: true }]);
  state.schedules[0].status = 'cancelled';
  assert.deepEqual(await state.service.open('first'), opened);
  assert.equal(state.requests.length, 1);
  assert.equal(state.db.prepare('SELECT prompt FROM daily_action_plan WHERE action_id=?').get('first').prompt, prompt);
});

test('first plan invalidates deleted, completed, cancelled and unattributed schedule evidence without leaking another contact', async context => {
  const state = fixture(context);
  state.actions.get('first').evidence = ['deleted', 'done', 'cancelled', 'other', 'unlinked'].map(scheduleId => ({
    type: 'schedule', scheduleId, timestamp: '2026-11-15T18:00:00+08:00', text: '原有安排'
  }));
  state.schedules.push(
    { id: 'done', title: '已经见面', startAt: '2026-11-15T18:00:00+08:00', status: 'done', source: { contact: '小雨' } },
    { id: 'cancelled', title: '已经取消', startAt: '2026-11-15T18:00:00+08:00', status: 'cancelled', source: { contact: '小雨' } },
    { id: 'other', title: '另一个联系人的秘密行程', startAt: '2026-11-15T18:00:00+08:00', status: 'open', source: { contact: '小夏' } },
    { id: 'unlinked', title: '无法确认对象的安排', startAt: '2026-11-15T18:00:00+08:00', status: 'open', source: null }
  );
  await state.service.open('first');
  const prompt = state.requests[0].text;
  const payload = JSON.parse(prompt.split('\n\n').find(part => part.startsWith('{')));
  assert.deepEqual(payload.scheduleEvidenceStatus.map(item => [item.scheduleId, item.state]), [
    ['deleted', 'deleted'], ['done', 'completed'], ['cancelled', 'cancelled'], ['other', 'unattributed'], ['unlinked', 'unattributed']
  ]);
  assert.deepEqual(payload.latestSchedules.map(item => item.id), ['done', 'cancelled']);
  assert.doesNotMatch(prompt, /另一个联系人的秘密行程|无法确认对象的安排|小夏/);
});
