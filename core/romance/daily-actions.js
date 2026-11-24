'use strict';

const { createHash } = require('node:crypto');
const { createDailyActionsStore } = require('../memory/stores/daily-actions');
const { intervalOf, effectiveGoal, intervalForGoal, signalsFrom, adjustInterval,
  FEEDBACK_WINDOW_DAYS, INTERVAL_META } = require('./goal-interval');

const DAY_MS = 86400000;

function localDate(value = new Date()) {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseTimestamp(value) {
  const text = String(value || '').trim();
  if (!text) return Number.NaN;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text) ? text.replace(' ', 'T') : text;
  const stamp = Date.parse(normalized);
  return Number.isFinite(stamp) ? stamp : Number.NaN;
}

/** 两个本地自然日之间差几天；解析失败返回 null。 */
function dayDifference(fromDate, toDate) {
  const from = Date.parse(`${fromDate}T00:00:00`);
  const to = Date.parse(`${toDate}T00:00:00`);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return Math.round((to - from) / DAY_MS);
}

/** 把「距上次对话多久、最后一句是谁说的」算好交给模型，避免它自己从时间戳里减。 */
function gapFor(messages, date, memberName) {
  const dated = (messages || []).filter(message => Number.isFinite(parseTimestamp(message.ts)));
  const last = dated[dated.length - 1];
  if (!last) {
    return { known: false, daysSinceLastMessage: null, lastMessageAt: '', lastSpeaker: 'unknown', ownerSpokeLast: null, datedMessageCount: 0 };
  }
  const days = dayDifference(localDate(new Date(parseTimestamp(last.ts))), date);
  return {
    known: days != null,
    daysSinceLastMessage: days,
    lastMessageAt: last.ts,
    lastSpeaker: last.isOwner === true ? '我' : last.isOwner === false ? memberName : '未确认',
    ownerSpokeLast: last.isOwner ?? null,
    datedMessageCount: dated.length
  };
}

/** 近 N 天内的消息条数，用来判断「聊得很勤」。 */
function recentMessageCount(messages, date, days = 7) {
  const since = Date.parse(`${date}T00:00:00`) - days * DAY_MS;
  if (!Number.isFinite(since)) return 0;
  let count = 0;
  for (const message of messages || []) {
    const at = parseTimestamp(message.ts);
    if (Number.isFinite(at) && at >= since) count += 1;
  }
  return count;
}

function shiftDate(date, days) {
  const at = new Date(`${date}T00:00:00`);
  if (!Number.isFinite(at.getTime())) return date;
  at.setDate(at.getDate() + days);
  return localDate(at);
}

function limitedObject(value, limit) {
  let remaining = limit;
  const copy = (entry, depth = 0) => {
    if (remaining <= 0 || depth > 8 || entry == null) return undefined;
    if (typeof entry === 'string') {
      const text = entry.slice(0, remaining);
      remaining -= text.length;
      return text;
    }
    if (typeof entry === 'number' || typeof entry === 'boolean') { remaining -= 16; return entry; }
    if (Array.isArray(entry)) return entry.slice(0, 80).map(child => copy(child, depth + 1)).filter(child => child !== undefined);
    if (typeof entry !== 'object') return undefined;
    return Object.fromEntries(Object.entries(entry).slice(0, 100).filter(([key]) => !['__proto__', 'constructor', 'prototype'].includes(key)).flatMap(([key, child]) => {
      remaining -= key.length;
      const result = copy(child, depth + 1);
      return result === undefined ? [] : [[key, result]];
    }));
  };
  return copy(value) || {};
}

function recentMessages(messages) {
  let remaining = 12000;
  const result = [];
  for (const message of messages.slice(-80).reverse()) {
    if (remaining <= 0) break;
    const original = String(message.content || '');
    const content = original.slice(0, Math.min(1500, remaining));
    remaining -= content.length;
    result.push({ id: message.id, sender: message.sender || message.name || '', ts: message.ts || '',
      isOwner: message.isOwner ?? null, speakerRole: message.speakerRole, type: message.type || 'text', source: message.source, content, truncated: content.length < original.length });
  }
  return result.reverse();
}

function friendlyError(error) {
  const text = String(error?.message || error || '');
  if (/未配置|api.?key|credential|401|403/i.test(text)) return '模型服务尚未配置或密钥无效，请在设置中检查后重试。';
  if (/timeout|timed out|超时|abort/i.test(text)) return '推荐生成超时，请点击更新此人推荐重试。';
  if (/JSON|格式|依据|证据|输出|结构/.test(text)) return '模型返回的推荐未通过格式或依据校验，请重试。';
  return '暂时无法生成推荐，请点击更新此人推荐重试；已有结果已保留。';
}

function createDailyActionsService({ chatDb, relationships, schedules, runTask, getConfig = () => ({}), now = () => new Date(), store = createDailyActionsStore(chatDb.db) }) {
  const queue = [];
  const inFlight = new Set();
  let processing = null;
  store.recover(new Date(now()).toISOString());

  function members() {
    const config = getConfig();
    const self = new Set((config.selfNicknames || []).map(name => String(name).trim()));
    const state = relationships.list();
    return chatDb.listMembers().filter(member => member.name && member.name !== 'inbox' && !/未归属/.test(member.name) && !self.has(member.name))
      .map(member => ({ member, relationship: state.relationships.find(item => item.contactName === member.name && item.id === state.primaryId)
        || state.relationships.find(item => item.contactName === member.name) || null }))
      .sort((left, right) => Number(right.relationship?.id === state.primaryId) - Number(left.relationship?.id === state.primaryId)
        || Number(!!right.member.important) - Number(!!left.member.important) || Number(right.member.lastMessageId || 0) - Number(left.member.lastMessageId || 0));
  }

  function contextFor(member, relationship, date) {
    const config = getConfig();
    const context = chatDb.contactContext(member.name, { limit: 80, hotOnly: false }) || {};
    const fullMember = chatDb.getMember(member.name) || member;
    const goal = String(relationship?.goal || fullMember.socialGoal || '').trim().slice(0, 1200);
    const start = new Date(now());
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 7);
    const relatedSchedules = schedules.listSchedules({ status: 'open' }).filter(item => item.status === 'open'
      && item.source?.contact === member.name && Date.parse(item.endAt || item.startAt) >= start.getTime() && Date.parse(item.startAt) < end.getTime())
      .sort((left, right) => String(left.startAt).localeCompare(String(right.startAt))).slice(0, 10)
      .map(item => ({ id: item.id, title: String(item.title || '').slice(0, 160), detail: String(item.detail || '').slice(0, 500), startAt: item.startAt, endAt: item.endAt || null }));
    const messages = recentMessages(context.recentMessages || []);
    const gap = gapFor(messages, date, member.name);
    const interval = adjustInterval(intervalOf(relationship, fullMember),
      signalsFrom({ gap, recentCount: recentMessageCount(messages, date),
        feedback: store.feedbackWindow(member.id, shiftDate(date, -FEEDBACK_WINDOW_DAYS), shiftDate(date, -1)) }));
    const profile = limitedObject(fullMember.profile || context.profile || {}, 10000);
    const analysis = limitedObject(fullMember.profileMeta?.relationshipAnalysis || {}, 5000);
    const summary = limitedObject(context.chatSummary || {}, 4000);
    const evidenceSources = [];
    if (goal) evidenceSources.push({ id: 'goal', type: 'goal', label: '你的关系目标', text: goal });
    for (const [section, fields] of Object.entries(profile)) {
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) continue;
      for (const [field, value] of Object.entries(fields)) {
        if (typeof value !== 'string' || !value.trim()) continue;
        evidenceSources.push({ id: `profile:${section}:${field}`, type: 'profile', label: `${section} · ${field}`, text: value,
          timestamp: fullMember.profileMeta?.updatedAt || fullMember.profileMeta?.generatedAt || '' });
      }
    }
    for (const [field, value] of Object.entries(analysis)) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      if (text && !['[]', '{}'].includes(text)) evidenceSources.push({ id: `analysis:${field}`, type: 'analysis', label: `关系分析 · ${field}`, text: text.slice(0, 1200) });
    }
    const summaryText = typeof summary.summary === 'string' ? summary.summary : typeof summary.text === 'string' ? summary.text : '';
    if (summaryText) evidenceSources.push({ id: 'summary', type: 'summary', label: '已有聊天摘要', text: summaryText.slice(0, 1200), timestamp: summary.updatedAt || '' });
    for (const message of messages) {
      if (message.id == null || !message.content.trim()) continue;
      evidenceSources.push({ id: `message:${message.id}`, type: 'message', label: message.isOwner === true ? '我' : message.isOwner === false ? member.name : '身份未确认',
        text: message.content, messageId: message.id, timestamp: message.ts, truncated: message.truncated });
    }
    for (const item of relatedSchedules) evidenceSources.push({ id: `schedule:${item.id}`, type: 'schedule', label: '已关联日程', text: item.title + (item.detail ? `：${item.detail}` : ''), timestamp: item.startAt, scheduleId: item.id });
    const historyStart = new Date(start);
    historyStart.setDate(historyStart.getDate() - 7);
    const previousActions = store.history(member.id, localDate(historyStart), date).map(action => ({ id: action.id, kind: action.kind,
      title: action.title, summary: action.summary, status: action.status, date: action.date }));
    return {
      date, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      contact: { name: member.name, remark: member.remark || '' }, goal, missingGoal: !goal,
      relationship: relationship ? { type: relationship.type, stage: relationship.stage, status: relationship.status,
        note: String(relationship.note || '').slice(0, 2000), updatedAt: relationship.updatedAt || '' } : null,
      userPersona: String(config.userPersona || '').slice(0, 2000), profile, relationshipAnalysis: analysis,
      profileUpdatedAt: fullMember.profileMeta?.updatedAt || fullMember.profileMeta?.generatedAt || '',
      chatSummary: summary, recentMessages: messages, gap,
      interval: { id: interval.id, label: interval.label, days: interval.days, baseDays: interval.baseDays, reasons: interval.reasons },
      messageCoverage: { ...(context.messageCoverage || {}), inputPreviewCount: messages.length,
        inputTruncated: messages.length < (context.recentMessages || []).length || messages.some(message => message.truncated) },
      schedules: relatedSchedules, previousActions, evidenceSources
    };
  }

  function fingerprint(context) {
    const { previousActions, evidenceSources, ...input } = context;
    return createHash('sha256').update(JSON.stringify(input)).digest('hex');
  }

  function list() {
    const date = localDate(now());
    const contacts = members().map(({ member, relationship }) => {
      const batch = store.batch(member.id, date);
      const context = contextFor(member, relationship, date);
      const interval = context.interval;
      return {
        contactName: member.name, relationshipId: relationship?.id || '', label: relationship?.label || member.remark || member.name,
        goal: context.goal, missingGoal: context.missingGoal,
        interval: interval.id, intervalLabel: interval.label, intervalDays: interval.days,
        intervalBaseDays: interval.baseDays, intervalReasons: interval.reasons, gap: context.gap,
        status: batch?.status || 'missing', error: batch?.error || '',
        generatedAt: batch?.generatedAt || '', emptyReason: batch?.emptyReason || '',
        hasNewData: !!batch?.fingerprint && batch.fingerprint !== fingerprint(context),
        actions: store.actions(member.id, date).map(({ memberId, ...action }) => action)
      };
    });
    return { date, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, intervalPresets: INTERVAL_META, contacts };
  }

  async function drain() {
    while (queue.length) {
      const job = queue.shift();
      try {
        const selected = members().find(item => item.member.id === job.memberId && item.relationship?.id === job.relationshipId);
        if (!selected || job.date !== localDate(now())) {
          store.setStatus(job.memberId, job.date, 'error', new Date(now()).toISOString(), '联系人资料或日期已变化，请重新生成。');
          continue;
        }
        store.setStatus(job.memberId, job.date, 'running', new Date(now()).toISOString());
        const context = contextFor(selected.member, selected.relationship, job.date);
        // 走到这里一定有依据：没填社交目的（unset）或被设为「暂停」的联系人不会入队；
        // 能进来的要么目标本身就是一条依据，要么是「3 天内有日程」把它顶进来，而日程也会进依据。
        const result = await runTask('daily_actions', context, { config: getConfig(), timeoutMs: 60000, retries: 0 });
        if (!result?.ok || !Array.isArray(result.actions)) throw new Error(result?.error || '模型输出结构无效');
        const stillExists = members().some(item => item.member.id === job.memberId && item.relationship?.id === job.relationshipId);
        if (!stillExists) throw new Error('联系人资料已删除');
        store.saveResult(job.memberId, job.date, result, fingerprint(context), new Date(now()).toISOString());
        if (result.resting) store.setStatus(job.memberId, job.date, 'resting', new Date(now()).toISOString());
      } catch (error) {
        store.setStatus(job.memberId, job.date, 'error', new Date(now()).toISOString(), friendlyError(error));
      } finally { inFlight.delete(job.key); }
    }
  }

  function kick() {
    if (processing || !queue.length) return;
    processing = Promise.resolve().then(drain).finally(() => {
      processing = null;
      kick();
    });
  }

  /** 未来 3 天内有明确关联的日程时，节奏要让位：承诺和生日不能因为「上周刚聊过」而漏掉。 */
  function upcomingScheduleContacts() {
    const start = new Date(now());
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 3);
    const names = new Set();
    for (const item of schedules.listSchedules({ status: 'open' })) {
      if (item.status !== 'open' || !item.source?.contact) continue;
      const at = Date.parse(item.startAt);
      if (Number.isFinite(at) && at >= start.getTime() && at < end.getTime()) names.add(item.source.contact);
    }
    return names;
  }

  /** 只取算间隔需要的那几样，不组装完整上下文。 */
  function intervalState(member, relationship, date) {
    const context = chatDb.contactContext(member.name, { limit: 80, hotOnly: false }) || {};
    const messages = recentMessages(context.recentMessages || []);
    const gap = gapFor(messages, date, member.name);
    return adjustInterval(intervalOf(relationship, member),
      signalsFrom({ gap, recentCount: recentMessageCount(messages, date),
        feedback: store.feedbackWindow(member.id, shiftDate(date, -FEEDBACK_WINDOW_DAYS), shiftDate(date, -1)) }));
  }

  function shouldRest(member, interval, date, scheduleSoon) {
    if (scheduleSoon.has(member.name)) return false;
    if (interval.days == null) return true;
    if (interval.days <= 1) return false;
    const lastDate = store.lastGeneratedDate(member.id, date);
    if (!lastDate) return false;
    const gap = dayDifference(lastDate, date);
    if (gap == null) return false;
    return gap < interval.days;
  }

  function restReason(interval, memberId, date) {
    if (interval.id === 'unset') return '还没填社交目的，这里暂不生成今日行动；填了之后会按目的安排节奏。';
    if (interval.days == null) return '这条关系的社交目的是「暂停」，今天不主动生成建议；有日程时会照常提醒。';
    const lastDate = store.lastGeneratedDate(memberId, date);
    const gap = lastDate ? dayDifference(lastDate, date) : null;
    const ago = gap == null ? '上次' : `${gap} 天前`;
    const detail = interval.reasons?.length ? `（${interval.reasons.join('、')}）` : '';
    const base = interval.baseDays && interval.baseDays !== interval.days
      ? `目标基准 ${interval.baseDays} 天，按现在的情况调到 ${interval.days} 天${detail}`
      : `约每 ${interval.days} 天一次${detail}`;
    return `${base}；${ago}刚给过建议，今天先不打扰。有新资料或临近日程时会照常生成。`;
  }

  function generate({ relationshipId = '', force = false } = {}) {
    const date = localDate(now());
    const scheduleSoon = force ? new Set() : upcomingScheduleContacts();
    let selected = members();
    if (relationshipId) {
      selected = selected.filter(item => item.relationship?.id === relationshipId);
      if (!selected.length) return { ok: false, status: 404, error: '联系人或关系不存在，请刷新首页。' };
    }
    for (const { member, relationship: existing } of selected) {
      const relationship = existing || relationships.ensureForContact(member.name);
      if (!relationship) continue;
      const key = `${member.id}|${date}`;
      const batch = store.batch(member.id, date);
      if (inFlight.has(key) || (batch && !force)) continue;
      if (!force && store.actions(member.id, date).filter(action => action.status !== 'pending').length >= 2) continue;
      if (!force) {
        const interval = intervalState(member, relationship, date);
        if (shouldRest(member, interval, date, scheduleSoon)) {
          const context = contextFor(member, relationship, date);
          store.rest(member.id, date, member.name, relationship.id, fingerprint(context),
            restReason(interval, member.id, date), new Date(now()).toISOString());
          continue;
        }
      }
      store.queue(member.id, date, member.name, relationship.id, new Date(now()).toISOString());
      inFlight.add(key);
      queue.push({ key, memberId: member.id, relationshipId: relationship.id, date });
    }
    kick();
    return { ok: true, ...list() };
  }

  function getAction(id) {
    const action = store.get(id);
    if (!action) return null;
    const selected = members().find(item => item.member.id === action.memberId);
    if (!selected?.relationship) return null;
    const { memberId, ...publicAction } = action;
    return { ...publicAction, contactName: selected.member.name, relationshipId: selected.relationship.id };
  }

  function feedback(id, status) {
    if (!['pending', 'done', 'dismissed'].includes(status)) return { ok: false, status: 400, error: '请选择完成、今日忽略或撤销。' };
    const action = getAction(id);
    if (!action) return { ok: false, status: 404, error: '这条推荐已不存在，请刷新首页。' };
    if (action.date !== localDate(now())) return { ok: false, status: 409, error: '这不是今天的推荐，请刷新首页。' };
    if (!store.feedback(id, status, new Date(now()).toISOString())) {
      return { ok: false, status: 409, error: '推荐已更新，请刷新后再操作。' };
    }
    return { ok: true, action: { ...action, status } };
  }

  async function whenIdle() {
    while (processing) await processing;
  }

  return { list, generate, getAction, feedback, whenIdle };
}

let defaultService;
function service() {
  if (!defaultService) defaultService = createDailyActionsService({
    chatDb: require('../memory/chat-db'), relationships: require('../memory/stores/romance-relationships'),
    schedules: require('../memory/stores/schedules'), runTask: require('../engine/client').runTask,
    getConfig: require('../lib/config').loadConfig
  });
  return defaultService;
}

module.exports = { createDailyActionsService, localDate, limitedObject, gapFor, intervalOf, effectiveGoal,
  intervalForGoal, signalsFrom, adjustInterval, recentMessageCount, shiftDate, dayDifference, INTERVAL_META,
  list: (...args) => service().list(...args), generate: (...args) => service().generate(...args),
  getAction: (...args) => service().getAction(...args), feedback: (...args) => service().feedback(...args) };
