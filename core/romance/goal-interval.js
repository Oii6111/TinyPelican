'use strict';

// 今日行动的间隔 = 社交目的给出的基准 × 客观信号修正，日程临期时直接覆盖。
//
// 只有两类东西进得来：
//   1. 用户自己填的社交目的（goal / member.socialGoal）
//   2. 客观事实：聊天时间与方向、消息量、用户对历史建议的采纳情况、日程
//
// 关系类型 / 阶段 / 状态、画像与关系分析都是 AI 判断出来给用户看的描述性状态，
// 一律不参与这里的计算 —— 否则会形成"AI 自证天气"的闭环，
// 用户也没法通过改目标来控制系统行为。

const MAX_INTERVAL_DAYS = 30;
const ACTIVE_CHAT_MIN = 20;      // 近 7 天消息数达到这个量算「很活跃」
const LONG_SILENCE_DAYS = 14;    // 距上次对话超过这个天数算「很久没聊」
const FEEDBACK_WINDOW_DAYS = 7;  // 看多久以内的行动反馈

const INTERVALS = Object.freeze({
  pause: { id: 'pause', label: '暂停', days: null, hint: '不主动生成，有日程才提醒' },
  unset: { id: 'unset', label: '未设置目标', days: null, hint: '填了社交目的才会生成今日行动' },
  pursue: { id: 'pursue', label: '推进', days: 1, hint: '每天给一次建议' },
  build: { id: 'build', label: '了解', days: 2, hint: '约每两天一次' },
  maintain: { id: 'maintain', label: '维持', days: 6, hint: '约每周一次' }
});

const INTERVAL_META = Object.freeze([
  { id: 'pursue', label: INTERVALS.pursue.label, days: INTERVALS.pursue.days, hint: INTERVALS.pursue.hint },
  { id: 'build', label: INTERVALS.build.label, days: INTERVALS.build.days, hint: INTERVALS.build.hint },
  { id: 'maintain', label: INTERVALS.maintain.label, days: INTERVALS.maintain.days, hint: INTERVALS.maintain.hint },
  { id: 'pause', label: INTERVALS.pause.label, days: null, hint: INTERVALS.pause.hint }
]);

// 顺序有意义：先看「暂停」，再看「推进」，最后才落到「了解」。
// pursue 里必须把「成为/做 男女朋友、在一起、恋爱」这些说法收全——
// 漏掉一个，用户写的就是这个目标，却会被当成「没认出来」按默认节奏走。
const RULES = Object.freeze([
  { id: 'pause', re: /暂停|先放一放|放一放|缓一缓|冷处理|搁置|不再主动|不想联系|先不联系|先算了/ },
  { id: 'pursue', re: /追|表白|告白|确定关系|确立关系|脱单|男女朋友|女朋友|男朋友|在一起|恋人|情侣|恋爱|交往|约(他|她|出来|一次|见面)|推进|尽快|主动联系|单独见面/ },
  { id: 'maintain', re: /维持|保持|老朋友|好友|家人|父母|亲戚|偶尔|不定期|日常问候|礼尚往来/ },
  { id: 'build', re: /了解|熟悉|慢慢|先聊|多聊|观察|认识|试探/ }
]);

// 修正项：全部来自客观事实，没有一项来自 AI 的判断。
const ADJUSTMENTS = Object.freeze({
  awaitingReply: { factor: 0.5, label: '对方最后一句还没回' },
  adopted: { factor: 0.8, label: '最近采纳过建议' },
  activeChat: { factor: 1.5, label: '最近聊得很勤' },
  ignored: { factor: 1.5, label: '最近连续忽略建议' },
  longSilence: { factor: 2, label: '已经很久没聊' }
});

function effectiveGoal(relationship, member) {
  return String(relationship?.goal || member?.socialGoal || '').trim();
}

// matched 记录是哪个规则命中的；null 表示「没认出来，走了兜底」。
// 两者算出来的间隔可能一样（兜底恰好也是 build），但对用户是两种完全不同的信息：
// 「这是按你的目标算的」vs「你的目标我没看懂，先按默认来了」。
function intervalForGoal(goal) {
  const text = String(goal || '').trim();
  if (!text) return { ...INTERVALS.unset, matched: 'unset' };
  for (const rule of RULES) {
    if (rule.re.test(text)) return { ...INTERVALS[rule.id], matched: rule.id };
  }
  return { ...INTERVALS.build, matched: null };
}

// 关键词表只是「模型还没判过节奏时的兜底基准」。
// 最终天数由模型结合客观来源判定，存在 romance_interval_state 里（见 cadence.js）。
function intervalOf(relationship, member) {
  return intervalForGoal(effectiveGoal(relationship, member));
}

/** 把客观事实折成开关；阈值集中在这里，方便调。 */
function signalsFrom({ gap, recentCount, feedback } = {}) {
  const done = Number(feedback?.done || 0);
  const dismissed = Number(feedback?.dismissed || 0);
  const days = gap?.known === true ? Number(gap.daysSinceLastMessage) : null;
  return {
    awaitingReply: gap?.known === true && gap.ownerSpokeLast === false,
    adopted: done >= 1,
    activeChat: Number(recentCount || 0) >= ACTIVE_CHAT_MIN,
    ignored: dismissed >= 2 && done === 0,
    longSilence: days != null && days >= LONG_SILENCE_DAYS
  };
}

/** 基准 × 修正，夹在 1–30 天之间；暂停档不参与换算。 */
function adjustInterval(base, signals = {}) {
  if (base.days == null) return { base, id: base.id, label: base.label, days: null, baseDays: null, factor: null, reasons: [], matched: base.matched ?? null, source: base.source || null };
  let factor = 1;
  const reasons = [];
  for (const [key, rule] of Object.entries(ADJUSTMENTS)) {
    if (!signals[key]) continue;
    factor *= rule.factor;
    reasons.push(rule.label);
  }
  const days = Math.max(1, Math.min(MAX_INTERVAL_DAYS, Math.round(base.days * factor)));
  return { base, id: base.id, label: base.label, days, baseDays: base.days, factor, reasons, matched: base.matched ?? null, source: base.source || null };
}

module.exports = { INTERVALS, INTERVAL_META, RULES, ADJUSTMENTS, MAX_INTERVAL_DAYS, ACTIVE_CHAT_MIN,
  LONG_SILENCE_DAYS, FEEDBACK_WINDOW_DAYS, effectiveGoal, intervalForGoal, intervalOf, signalsFrom, adjustInterval };
