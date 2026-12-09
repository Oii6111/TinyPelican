// 小鹈鹕核心 — 联系人显示名的唯一实现（remark 优先）
// 数据模型：`name` 是身份键（微信昵称；群按发言人拼接），用于数据库、API 入参、去重；
// `remark` 是备注（用户设置的或截图读到的显示名），只用于展示。
// 规则：凡是给人看的地方都优先用备注，没有备注才回退昵称。
// ⚠️ 前端另有一份等价实现在 dashboard/src/display-name.mjs，改这里必须同步改那边（反之亦然）。
'use strict';

// 取一个字段的“可用值”：非字符串先转字符串，再 trim；空/空白一律视为没有。
function pick(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

// 显示名：备注优先，回退昵称。
// contact 可以是对象 { name, remark }、字符串（视为昵称，原样透传）、null/undefined（空串）。
function displayName(contact) {
  if (typeof contact === 'string') return contact;
  if (!contact || typeof contact !== 'object') return '';
  return pick(contact.remark) || pick(contact.name);
}

// 带昵称的展示：需要显示“备注 · 昵称”时用。
// 无备注、两者相同、或昵称为空时只返回显示名，不会出现“阮嘉奕 · 阮嘉奕”。
function displayLabel(contact, options) {
  const withName = Boolean(options && options.withName);
  const base = displayName(contact);
  if (!withName) return base;
  if (!contact || typeof contact !== 'object') return base;
  const nickname = pick(contact.name);
  if (!nickname || nickname === base) return base;
  return `${base} · ${nickname}`;
}

module.exports = { displayName, displayLabel };
