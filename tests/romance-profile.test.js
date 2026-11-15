'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TEMPLATE, profileGaps } = require('../core/memory/profile-template');
const { buildContactProfilePrompt, isProfileConclusion } = require('../core/engine/prompts/contact-profile');

test('恋爱情感画像覆盖七个维度并保留证据边界', () => {
  assert.deepEqual(TEMPLATE.map(group => group.section), [
    '关系动力学与权力格局', '依恋与防御线索', '核心心理需求与情感缺口', '聊天行为与语言模式',
    '生活脚本、价值观与爱的语言', '危险信号与止损指标', '从画像到行动地图'
  ]);
  const prompt = buildContactProfilePrompt({ name: '林小夏', remark: '小夏' }, {
    initiation: { ownerShare: 0.75, contactShare: 0.25 },
    messageBalance: { ownerToContactReadableCharRatio: 2.1 },
    sample: { totalSessions: 4, sufficientForInteraction: true }
  });
  assert.match(prompt, /主动比例和消息量只作描述性指标/);
  assert.match(prompt, /不能作为心理诊断/);
  assert.match(prompt, /不要使用“养鱼”/);
  assert.match(prompt, /0\.75/);
  assert.match(prompt, /relationshipAnalysis|assessment/);
  assert.equal(isProfileConclusion('2026-09-14聊天中提到正在实习'), false);
  assert.equal(isProfileConclusion('可能与回避线索一致；样本不足'), true);
});

test('画像缺口优先显示恋爱观察字段而非旧社交字段', () => {
  const gaps = profileGaps({ '关系动力学与权力格局': { 关系阶段: '样本不足' } });
  assert.equal(gaps.find(field => field.label === '关系阶段').state, 'known');
  assert.ok(gaps.some(field => field.label === '追逃循环信号'));
  assert.ok(gaps.some(field => field.label === '安全优先提醒'));
});
