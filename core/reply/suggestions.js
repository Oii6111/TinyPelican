// 回复建议服务：复制聊天归档后，用模型引擎快速生成多组「连贯消息方案」（不走 DSH Agent）。
// 一组方案 = 按发送顺序排列的 1~N 条短消息；支持「换一批」和「按用户描述重写」。
'use strict';

const { runTask } = require('../engine/client');
const { loadConfig } = require('../lib/config');
const { log } = require('../lib/log');
const chatDb = require('../memory/chat-db');
const store = require('./suggestion-store');
const { profileGaps } = require('../memory/profile-template');
const webSearch = require('../channels/web-search');
const { resolveProvider } = require('../engine/providers');
const memory = require('../memory/chat-memory');

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

// chatDb 的历史行发件人字段是 sender，legacy/搜索结果是 name —— 统一成 { name, ts, type, content }，
// 免得下游（提示词）读错字段把「谁说的」丢掉。
function normalizeMessage(m) {
  return {
    isOwner: m?.isOwner,
    name: String((m && (m.name || m.sender || m.senderName)) || ''),
    ts: String((m && (m.ts || m.timestamp)) || ''),
    type: String((m && m.type) || 'text'),
    content: String((m && m.content) || '')
  };
}

function latestTextMessage(contactDoc) {
  const messages = Array.isArray(contactDoc?.recentMessages)
    ? contactDoc.recentMessages
    : (Array.isArray(contactDoc?.messages) ? contactDoc.messages : []);
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.type === 'text' && String(m.content || '').trim()) {
      return normalizeMessage(m);
    }
  }
  return null;
}

// 身份覆盖率：isOwner 是布尔值的才是「确定是谁发的」。
// 一条都不确定时继续生成，等于让模型猜视角——这正是建议写错人的来源。
function identityCoverage(history) {
  const rows = Array.isArray(history) ? history : [];
  let known = 0;
  const names = new Set();
  for (const row of rows) {
    if (row && typeof row.isOwner === 'boolean') { known++; continue; }
    const name = String((row && (row.name || row.sender)) || '').trim();
    if (name) names.add(name);
  }
  return { total: rows.length, known, unknown: rows.length - known, names: [...names] };
}

// 模型输出 -> 方案列表：[{ tone, messages: ['第一条', '第二条'] }]
// 兼容旧的单条格式 { tone, text }（视为只有一条消息的方案）。
function normalizePlans(rawArray, { planCount = 3, maxMessagesPerPlan = 3, maxChars = 120, direction = '', sources = [], gaps = [] } = {}) {
  const itemLimit = clampInt(planCount, 1, 6, 3);
  const messageLimit = clampInt(maxMessagesPerPlan, 1, 6, 3);
  const seen = new Set();
  const out = [];
  const targets = new Set();

  for (const item of Array.isArray(rawArray) ? rawArray : []) {
    if (!item || typeof item !== 'object') continue;
    const tone = String(item.tone || item.label || '').trim() || '自然';
    const rawMessages = Array.isArray(item.messages) ? item.messages
      : (Array.isArray(item.texts) ? item.texts : [item.text]);

    const messages = [];
    for (const raw of rawMessages) {
      if (typeof raw !== 'string' && typeof raw !== 'number') continue;
      const text = String(raw).replace(/\s+/g, ' ').trim();
      if (!text || text.length > maxChars) continue;
      messages.push(text);
      if (messages.length >= messageLimit) break;
    }
    if (!messages.length) continue;

    const key = messages.join('\u0001');
    if (seen.has(key)) continue;
    seen.add(key);
    const selectedSources = sources.filter((source) => Array.isArray(item.sourceIds) && item.sourceIds.includes(source.id));
    const target = gaps.find((field) => field.id === item.profileTargetId);
    if (direction === 'fresh' && !selectedSources.length) continue;
    if (direction === 'discover' && (!target || targets.has(target.id))) continue;
    if (target) targets.add(target.id);
    out.push({ tone, messages, ...(selectedSources.length ? { sources: selectedSources } : {}), ...(target ? { profileTarget: { id: target.id, label: target.label, section: target.section } } : {}) });
    if (out.length >= itemLimit) break;
  }
  return out;
}

function canSuggest({ contact, cfg }) {
  const capture = (cfg && cfg.capture) || {};
  const rs = capture.replySuggestions || {};
  if (!capture.enabled || rs.enabled === false) return false;
  if (!contact) return false;
  return true;
}

function historicalContext(contact, latestText, limit = 8, config) {
  const terms = String(latestText || '').match(/[\u4e00-\u9fff]{2,}|[A-Za-z0-9]{3,}/g) || [];
  const unique = [...new Set(terms)].slice(0, 4);
  const rows = [];
  for (const term of unique) rows.push(...chatDb.searchMessages(term, { contact, limit: 3, config }));
  const seen = new Set();
  return rows
    .filter((row) => {
      const key = `${row.ts}|${row.name || row.sender || ''}|${row.content}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(-limit)
    .map(normalizeMessage);
}

function normalizeTargetWindow(targetWindow) {
  if (!targetWindow || !targetWindow.handle) return null;
  return {
    handle: String(targetWindow.handle),
    pid: targetWindow.pid ? String(targetWindow.pid) : null,
    processName: targetWindow.processName || null,
    bounds: targetWindow.bounds ? {
      left: Number(targetWindow.bounds.left),
      top: Number(targetWindow.bounds.top),
      right: Number(targetWindow.bounds.right),
      bottom: Number(targetWindow.bounds.bottom)
    } : null,
    dpi: Number(targetWindow.dpi) || 0
  };
}

function planTexts(plans) {
  return (plans || []).map((p) => (p.messages || []).join(' / ')).filter(Boolean);
}

function limitsFor(rs, deep) {
  const planCount = clampInt(rs.optionCount, 1, 4, 3);
  if (deep) {
    const maxMessageChars = clampInt(rs.maxMessageChars, 8, 400, 40);
    return {
      planCount,
      maxMessagesPerPlan: clampInt(rs.maxMessagesPerPlan, 1, 12, 4),
      maxMessageChars,
      maxChars: clampInt(rs.maxOptionChars, 20, 400, 120),
      timeoutMs: clampInt(rs.deepTimeoutMs, 5000, 600000, 120000)
    };
  }
  const maxChars = clampInt(rs.maxOptionChars, 20, 400, 120);
  return {
    planCount,
    maxMessagesPerPlan: clampInt(rs.maxMessagesPerPlan, 1, 12, 4),
    maxMessageChars: clampInt(rs.maxMessageChars, 8, maxChars, Math.min(40, maxChars)),
    maxChars,
    timeoutMs: clampInt(rs.timeoutMs, 5000, 600000, 30000)
  };
}

// 生成/重新生成建议。
//  - 普通路径：contact + targetWindow 来自新复制的聊天；
//  - hint：用户自己描述想表达什么，按描述重写；
//  - rotate：换一批（同一上下文重新生成，避开已给过的说法）；
async function generateReplySuggestions({
  contact = '',
  targetWindow = null,
  config = null,
  hint = '',
  rotate = false,
  newTopic = false,
  direction = '',
  deep = false,
  latestBatch = null
} = {}) {
  const cfg = config || loadConfig();
  const capture = (cfg.capture) || {};
  const rs = capture.replySuggestions || {};
  const userHint = String(hint || '').trim();
  const rewrite = !!userHint || !!rotate || !!newTopic;
  const expireMs = clampInt(rs.expireSeconds, 30, 3600, 300) * 1000;

  const old = store.getCurrent();
  let ctx;
  let target = normalizeTargetWindow(targetWindow);

  if (rewrite) {
    // 换一批 / 按描述重写：复用上一批建议的上下文，不重新读剪贴板。
    if (!old || !old.context) return { ok: false, error: '没有可以重新生成的建议' };
    if (!canSuggest({ contact: old.contact, cfg })) {
      store.invalidate();
      return { ok: false, error: '回复建议已关闭' };
    }
    const base = old.context;
    target = old.targetWindow || null;
    ctx = {
      contact: base.contact,
      remark: base.remark,
      profile: base.profile,
      socialGoal: base.socialGoal,
      mode: newTopic ? 'new_topic' : (base.mode || 'reply'),
      topicDirection: newTopic ? (direction || 'history') : (base.topicDirection || 'history'),
      history: base.history,
      olderConversationContext: base.olderConversationContext,
      latestMessage: base.latestMessage,
      selfNicknames: base.selfNicknames,
      userPersona: base.userPersona || '',
      sourceFingerprint: base.sourceFingerprint,
      avoid: base.avoid || []
    };
  } else {
    if (!canSuggest({ contact, cfg })) {
      store.invalidate();
      return { ok: false, error: '未启用回复建议或没有识别到联系人' };
    }
    const maxHistory = clampInt(rs.maxHistoryMessages, 6, 40, 16);
    const doc = chatDb.contactContext(contact, { limit: maxHistory, hotOnly: true, config: cfg });
    if (!doc) {
      store.invalidate();
      return { ok: false, error: '没有找到该联系人的聊天记录' };
    }
    const latest = latestTextMessage(doc);
    if (!latest) {
      store.invalidate();
      return { ok: false, error: '最近没有可回复的文本消息' };
    }

    const selfNicknames = Array.isArray(cfg.selfNicknames) ? cfg.selfNicknames : [];
    const userPersona = typeof cfg.userPersona === 'string' ? cfg.userPersona.trim() : '';
    const isSelf = latest.isOwner;
    // 消息指纹：联系人 + 发送者 + 时间 + 类型 + 内容
    const fingerprint = [contact, latest.name, latest.ts, latest.type, latest.content].join('|');

    // 同一条消息（指纹相同）不重复生成
    if (old && old.mode !== 'new_topic' && old.contact === contact &&
        (old.sourceFingerprint === fingerprint || (!old.sourceFingerprint && old.sourceMessage === latest.content))) {
      // 用户又复制了一次同一段聊天：把既有建议原样还给浮窗（收起过也能重新弹出来），
      // 顺便刷新定位（可能换了窗口）与有效期；这样重复复制不会多花一次模型调用。
      store.reshow(old.id, { targetWindow: target, expiresAt: Date.now() + expireMs });
      log('info', 'reply', `同一段聊天再次复制，重新显示既有的 ${old.plans?.length || 0} 组建议：${contact}`);
      return { ok: true, suggestion: store.sanitize(store.getCurrent()), cached: true };
    }

    const profile = doc.profile || {};
    const socialGoal = doc.socialGoal || profile.socialGoal || profile.social_goal || profile.goal || '';
    ctx = {
      contact,
      remark: doc.remark || '',
      profile,
      socialGoal,
      mode: 'reply',
      history: (doc.recentMessages || []).slice(-maxHistory).map(normalizeMessage),
      olderConversationContext: historicalContext(contact, latest.content, rs.maxHistoricalMessages || 8, cfg),
      latestMessage: {
        text: latest.content,
        speaker: latest.name,
        isSelf,
        timestamp: latest.ts
      },
      selfNicknames,
      userPersona,
      sourceFingerprint: fingerprint,
      avoid: []
    };
  }

  const latestContext = chatDb.contactContext(ctx.contact, { limit: clampInt(rs.maxHistoryMessages, 6, 40, 24), hotOnly: true, config: cfg });
  if (latestContext) {
    ctx.profile = latestContext.profile;
    ctx.socialGoal = latestContext.socialGoal;
    ctx.remark = latestContext.remark;
    ctx.profileSkipped = latestContext.profileSkipped;
  }

  // 本次复制批次里的最新一条：如果它比库里新（归档还在路上或解析被跳过），
  // 就按复制内容生成，别对着旧消息给建议。
  if (latestBatch && latestBatch.ts && latestBatch.text) {
    const current = ctx.latestMessage || {};
    if (!current.timestamp || String(latestBatch.ts) > String(current.timestamp)) {
      const isSelf = typeof latestBatch.isSelf === 'boolean' ? latestBatch.isSelf : null;
      const exists = (ctx.history || []).some((m) => m.ts === latestBatch.ts && m.content === latestBatch.text);
      if (!exists) {
        ctx.history = [...(ctx.history || []), normalizeMessage({ name: latestBatch.speaker, ts: latestBatch.ts, type: 'text', content: latestBatch.text, isOwner: isSelf })];
      }
      ctx.latestMessage = {
        text: String(latestBatch.text),
        speaker: String(latestBatch.speaker || ''),
        isSelf,
        timestamp: String(latestBatch.ts)
      };
      ctx.sourceFingerprint = [ctx.contact, latestBatch.speaker || '', latestBatch.ts, 'text', latestBatch.text].join('|');
      log('info', 'reply', `本批最新消息比库里新，按复制内容生成：${ctx.contact}`);
    }
  }

  // 身份一条都判不出来时不要硬生成：模型只能猜「谁说的」，写错视角比不写更糟。
  // 换一批/按描述重写沿用上一批上下文（当时已经判过），不再重复拦截。
  const coverage = identityCoverage(ctx.history);
  if (!rewrite && coverage.total > 0 && coverage.known === 0) {
    store.invalidate();
    log('warn', 'reply', `身份无法判定，已拦截建议：${ctx.contact}（发送者：${coverage.names.join('、') || '未知'}）`);
    return { ok: false, error: '无法区分聊天里哪条是你发的：请在「设置 → 记忆输入 → 微信聊天记录」填写你自己的微信昵称，再复制一次聊天。' };
  }
  ctx.identityUnknown = coverage.unknown;
  ctx.identityNames = coverage.names;
  ctx.now = Date.now();

  ctx.userPersona = deep ? String(cfg.userPersona || '') : '';
  ctx.chatSummary = deep ? (latestContext?.chatSummary || {}) : {};
  ctx.summaryStatus = deep ? (memory.getStatus(ctx.contact)?.jobs.find((job) => job.kind === 'summary')?.status || 'missing') : '';
  ctx.deep = !!deep;
  ctx.topicDirection = ctx.mode === 'new_topic' ? (ctx.topicDirection || 'history') : '';
  if (ctx.topicDirection && !['casual', 'fresh', 'discover', 'history'].includes(ctx.topicDirection)) return { ok: false, error: '新话题方向无效' };
  ctx.profileGaps = ctx.topicDirection === 'discover' ? profileGaps(ctx.profile, ctx.profileSkipped, { includeBusiness: /商务|业务|合作|采购|预算|客户|产品|生意|销售/.test(userHint) }).filter((field) => field.eligible) : [];
  ctx.searchSources = [];

  // 新复制：旧建议立刻失效，避免用户看到过期建议；
  // 换一批/按描述重写：保留当前卡片到新方案返回，期间卡片显示“正在重写”。
  if (!rewrite) store.invalidate();
  const token = store.beginGeneration();

  const lim = limitsFor(rs, deep);
  const { planCount, maxMessagesPerPlan, maxChars, maxMessageChars } = lim;

  // 先把「生成中」挂出去：浮窗能立刻显示出来并放上「思考中」，不用等模型返回。
  store.setPending({
    contact: ctx.contact,
    sourceMessage: ctx.latestMessage?.text || '',
    sourceSpeaker: ctx.latestMessage?.speaker || '',
    sourceIsSelf: ctx.latestMessage?.isSelf ?? null,
    mode: deep ? 'deep' : 'fast',
    topic: ctx.mode === 'new_topic',
    direction: ctx.topicDirection,
    stage: ctx.topicDirection === 'fresh' ? 'searching' : 'generating',
    hint: userHint,
    targetWindow: target
  });

  try {
    if (ctx.topicDirection === 'discover' && !ctx.profileGaps.length) throw new Error('暂时没有适合继续询问的画像缺口，请选择其他话题方向');
    if (ctx.topicDirection === 'fresh') {
      const result = await webSearch.search(webSearch.topicQuery(ctx.profile), cfg);
      const used = new Set(old?.context?.usedSourceUrls || []);
      const fresh = result.results.filter((source) => !used.has(source.url));
      ctx.searchSources = fresh.length ? fresh : result.results;
      if (store.isLatestGeneration(token) && store.getPending()) store.getPending().stage = 'generating';
    }
    if (!store.isLatestGeneration(token)) return { ok: false, error: '建议已被更新的聊天覆盖' };
    const taskCtx = { ...ctx, userHint, planCount, maxMessagesPerPlan, maxMessageChars };
    let r = null;
    // 深度思考走每个联系人自己的 DSH 会话：首轮注入规则，之后只追加新聊天。
    // 既有长期上下文、又能吃到前缀缓存；会话不可用时回退直连，不让用户空等。
    if (deep && cfg.agent && rs.agentSession !== false) {
      try {
        r = await require('../agent/suggest-session').generate({ ctx: taskCtx, config: cfg, timeoutMs: lim.timeoutMs });
      } catch (e) {
        log('warn', 'reply', '深度会话异常，回退直连：' + String((e && e.message) || e));
        r = null;
      }
      if (!r || !r.ok) log('warn', 'reply', '深度会话不可用，回退直连：' + String((r && r.error) || '未知错误'));
    }
    if (!r || !r.ok) {
      r = await runTask('reply_suggestions', taskCtx, {
        config: cfg,
        timeoutMs: lim.timeoutMs,
        // thinking: false = 关掉模型思考（快速模式默认）；深度思考模式才打开
        thinking: !!deep,
        model: resolveProvider(cfg).model
      });
    }

    if (!store.isLatestGeneration(token)) return { ok: false, error: '建议已被更新的聊天覆盖' };
    if (!r.ok) {
      store.clearPending();
      log('warn', 'reply', '回复建议生成失败：' + (r.error || ''));
      return { ok: false, error: r.error || '模型调用失败' };
    }

    const plans = normalizePlans(r.array, { planCount, maxMessagesPerPlan, maxChars, direction: ctx.topicDirection, sources: ctx.searchSources, gaps: ctx.profileGaps });
    if (!plans.length) {
      store.clearPending();
      log('warn', 'reply', '回复建议模型输出为空或无法解析');
      return { ok: false, error: '模型没有给出可用的建议' };
    }

    const nextAvoid = [...(ctx.avoid || []), ...planTexts(plans)].slice(-12);
    const suggestion = {
      id: store.createId(),
      contact: ctx.contact,
      sourceMessage: ctx.latestMessage.text,
      sourceSpeaker: ctx.latestMessage.speaker,
      sourceIsSelf: ctx.latestMessage.isSelf ?? null,
      sourceFingerprint: ctx.sourceFingerprint,
      mode: ctx.mode || 'reply',
      direction: ctx.topicDirection,
      deep: !!deep,
      summaryStatus: ctx.summaryStatus,
      summaryAvailable: !!ctx.chatSummary.summary,
      hint: userHint,
      plans,
      activePlan: null,
      showToken: 1,
      context: { ...ctx, avoid: nextAvoid, usedSourceUrls: [...new Set([...(old?.context?.usedSourceUrls || []), ...plans.flatMap((plan) => (plan.sources || []).map((source) => source.url))])].slice(-40) },
      targetWindow: target,
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + expireMs
    };
    store.replaceSuggestion(suggestion);
    const total = plans.reduce((n, p) => n + p.messages.length, 0);
    log('info', 'reply', `已生成${ctx.mode === 'new_topic' ? '新话题' : '回复'}建议：${ctx.contact}（${plans.length} 组 / ${total} 条${userHint ? '，按用户描述' : rotate ? '，换一批' : ''}${deep ? '，深度思考' : ''}）`);
    return { ok: true, suggestion: store.sanitize(suggestion) };
  } catch (e) {
    if (store.isLatestGeneration(token)) store.clearPending();
    log('warn', 'reply', '回复建议生成异常：' + String((e && e.message) || e));
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// 顺序发送中「换一批」：只重写这一组还没发出去的那几条。
// 关键是把用户已经发出去的几条带进提示词，否则续写会和已发内容语境割裂。
async function regenerateRemaining({ deep = false, config = null } = {}) {
  const cfg = config || loadConfig();
  const rs = (cfg.capture && cfg.capture.replySuggestions) || {};

  const s = store.getCurrent();
  if (!s || !s.context) return { ok: false, error: '没有可以重写的建议' };
  if (!canSuggest({ contact: s.contact, cfg })) return { ok: false, error: '回复建议已关闭' };

  const active = s.activePlan;
  if (!active || !(active.remaining || []).length) return { ok: false, error: '当前不在顺序发送中' };

  const lim = limitsFor(rs, deep);
  const sent = (active.sent || []).slice();
  const latest = chatDb.contactContext(s.contact, { limit: 24, hotOnly: true, config: cfg }) || {};
  const context = { ...s.context, profile: latest.profile || {}, remark: latest.remark || '', socialGoal: latest.socialGoal || '', deep: !!deep, userPersona: deep ? String(cfg.userPersona || '') : '', chatSummary: deep ? latest.chatSummary || {} : {} };
  // 已经试过的「剩下的几条」也算不要重复
  const avoid = [...(active.avoid || []), active.remaining.join(' / ')].filter(Boolean);

  const token = store.beginGeneration();
  store.setPending({
    contact: s.contact,
    sourceMessage: s.sourceMessage,
    sourceSpeaker: s.sourceSpeaker,
    sourceIsSelf: s.sourceIsSelf,
    mode: deep ? 'deep' : 'fast',
    hint: '',
    topic: s.mode === 'new_topic',
    direction: s.direction || '',
    stage: 'generating',
    targetWindow: s.targetWindow
  });

  try {
    const r = await runTask('reply_followup', {
      ...context,
      sent,
      avoid,
      maxMessagesPerPlan: lim.maxMessagesPerPlan,
      maxMessageChars: lim.maxMessageChars
    }, {
      config: cfg,
      timeoutMs: lim.timeoutMs,
      thinking: !!deep,
      model: resolveProvider(cfg).model
    });

    if (!store.isLatestGeneration(token)) return { ok: false, error: '建议已被更新的聊天覆盖' };
    if (!r.ok) {
      store.clearPending();
      log('warn', 'reply', '续写剩余消息失败：' + (r.error || ''));
      return { ok: false, error: r.error || '模型调用失败' };
    }

    const plans = normalizePlans(r.array, { planCount: 1, maxMessagesPerPlan: lim.maxMessagesPerPlan, maxChars: lim.maxChars, direction: context.topicDirection, sources: context.searchSources, gaps: context.profileGaps });
    if (!plans.length) {
      store.clearPending();
      log('warn', 'reply', '续写剩余消息为空或无法解析');
      return { ok: false, error: '模型没有给出可用的续写' };
    }

    store.clearPending();
    store.replaceRemaining(s.id, plans[0].messages, avoid);
    if (Number.isInteger(active.planIndex)) s.plans[active.planIndex] = { ...s.plans[active.planIndex], ...plans[0] };
    s.context = context;
    s.deep = !!deep;
    s.summaryAvailable = !!context.chatSummary.summary;
    s.summaryStatus = deep ? memory.getStatus(s.contact)?.jobs.find((job) => job.kind === 'summary')?.status || 'missing' : '';
    log('info', 'reply', `已重写「${s.contact}」剩余的 ${plans[0].messages.length} 条消息（已发 ${sent.length} 条作为上下文）${deep ? '，深度思考' : ''}`);
    return { ok: true, suggestion: store.sanitize(store.getCurrent()) };
  } catch (e) {
    if (store.isLatestGeneration(token)) store.clearPending();
    log('warn', 'reply', '续写剩余消息异常：' + String((e && e.message) || e));
    return { ok: false, error: String((e && e.message) || e) };
  }
}

module.exports = {
  generateReplySuggestions,
  regenerateRemaining,
  latestTextMessage,
  normalizeMessage,
  normalizePlans,
  canSuggest,
  historicalContext,
  identityCoverage
};
