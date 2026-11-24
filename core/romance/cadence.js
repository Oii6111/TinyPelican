'use strict';

// 今日行动：把「该不该打扰、隔几天、说什么」交给一次模型判定的输入与护栏。
//
// 来源只有两类（都是可核查的事实，不含模型自己对关系的描述）：
//   1. 用户自己写的社交目的
//   2. 客观事实：距上次对话多久、谁说的最后一句、近 7/30 天消息量、
//      用户对历史建议的采纳与忽略、临近日程
//
// 关系阶段 / 状态 / 画像结论一律不进这里。那些是模型推断出来的描述，
// 拿它们反过来决定提醒频率，就会变成「模型说关系升温 → 提醒变密 → 模型又据此说升温」的自证闭环。
//
// 模型有判断权，但结论必须落在下面这几条护栏里：
//   - 间隔 1–30 天
//   - 单次变动不超过上一版的 2 倍（不会今天每天、明天两周）
//   - 超出范围就夹住，并在决策日志里说明「被夹过」

const MIN_DAYS = 1;
const MAX_DAYS = 30;
const MAX_RATIO = 2;
const DEFAULT_DAYS = 2;

// 权重不是给模型做乘法的，是告诉它「拿不准时先听谁」以及日志里按什么顺序解释。
// 和上面的来源一一对应，改这里就是改决策口径。
const WEIGHTS = Object.freeze({
  goal: 0.45,
  cadence: 0.25,
  feedback: 0.15,
  schedule: 0.15
});

const SOURCE_LABELS = Object.freeze({
  goal: '你写的社交目的',
  cadence: '聊天节奏（间隔 / 谁最后说的 / 消息量）',
  feedback: '你对历史建议的反馈',
  schedule: '临近日程'
});

function finite(value) {
  // Number(null) === 0、Number('') === 0，直接用会把「没有这个数」当成 0。
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 组装这次决策的证据包。只放客观来源，缺什么就标 null，别让模型去猜。
 */
function buildCadenceEvidence({ goal = '', gap = {}, messageStats = {}, feedback = {}, schedules = [], previous = null } = {}) {
  const days = gap && gap.known === true ? finite(gap.daysSinceLastMessage) : null;
  return {
    weights: { ...WEIGHTS },
    sources: {
      goal: {
        text: String(goal || '').trim(),
        note: '用户自己写的，权重最高；为空时不要替他编目标'
      },
      cadence: {
        daysSinceLastMessage: days,
        lastSpeaker: gap?.lastSpeaker || 'unknown',
        ownerSpokeLast: gap?.ownerSpokeLast ?? null,
        messages7d: finite(messageStats.messages7d) ?? 0,
        messages30d: finite(messageStats.messages30d) ?? 0,
        ownerShare: finite(messageStats.ownerShare),
        note: '纯事实。没有新导入记录不等于没联系，缺失就是 null，不要当成冷淡'
      },
      feedback: {
        done7d: finite(feedback?.done) ?? 0,
        dismissed7d: finite(feedback?.dismissed) ?? 0,
        note: '完成只代表用户做过，忽略只代表那天没采用，都不代表对方的态度'
      },
      schedule: {
        upcoming: (Array.isArray(schedules) ? schedules : []).slice(0, 5).map((item) => ({
          title: String(item.title || '').slice(0, 60),
          inDays: finite(item.inDays),
          at: String(item.at || '')
        })),
        note: '承诺和生日这类硬事件可以覆盖节奏：该提醒就必须提醒'
      }
    },
    previous: previous && finite(previous.days)
      ? { intervalDays: finite(previous.days), decidedAt: String(previous.decidedAt || ''), reason: String(previous.reason || '').slice(0, 200) }
      : null
  };
}

/**
 * 把模型给的天数夹进护栏。返回 { days, clamped, note }。
 * previousDays 为上一版决策；没有上一版就不做 ±2 倍约束。
 */
function clampIntervalDays(value, previousDays = null, { minDays = MIN_DAYS, maxDays = MAX_DAYS, ratio = MAX_RATIO } = {}) {
  const notes = [];
  const previous = finite(previousDays);
  let days = finite(value);
  if (days == null) {
    days = previous && previous > 0 ? previous : DEFAULT_DAYS;
    notes.push('模型没给出可用天数，沿用上一版');
  }
  days = Math.round(days);

  const bounded = Math.min(maxDays, Math.max(minDays, days));
  if (bounded !== days) notes.push(`夹到 ${minDays}–${maxDays} 天`);
  days = bounded;

  if (previous != null && previous > 0) {
    const low = Math.max(minDays, Math.ceil(previous / ratio));
    const high = Math.min(maxDays, Math.floor(previous * ratio));
    const limited = Math.min(high, Math.max(low, days));
    if (limited !== days) {
      notes.push(`单次变动不超过 ${ratio} 倍，从 ${days} 天收到 ${limited} 天`);
      days = limited;
    }
  }
  return { days, clamped: notes.length > 0, note: notes.join('；') };
}

module.exports = {
  WEIGHTS, SOURCE_LABELS, MIN_DAYS, MAX_DAYS, MAX_RATIO, DEFAULT_DAYS,
  buildCadenceEvidence, clampIntervalDays
};
