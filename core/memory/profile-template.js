'use strict';

const GROUPS = [
  ['relationshipDynamics', '关系动力学与权力格局', 'observe', [
    ['关系阶段', '破冰期、舒适期、暧昧期、友谊期或关系定义期；必须附证据和样本范围'],
    ['主动发起比例', '双方发起对话的可观测比例，只记录数值和时间窗口，不把比例直接等同于价值高低'],
    ['投入对称性', '消息量、文本长度、表情或附件互动的对比，说明样本限制'],
    ['回复时间动力学', '回复间隔的中位数、波动和长间隔比例，不推断已读或动机'],
    ['互动深度', '从日常、兴趣到情绪和脆弱自我披露的可见层次'],
    ['追逃循环信号', '主动增加后是否伴随延迟、回避或重新靠近；只写重复模式和反例'],
    ['关系互惠线索', '双方主动、回应、邀约、兑现和修复的具体行为']
  ]],
  ['attachmentDefense', '依恋与防御线索', 'model', [
    ['依恋维度', '分别评估亲密回避和被弃焦虑的聊天线索，并标记低、中、高或样本不足'],
    ['依恋风格假设', '安全、焦虑、回避、恐惧回避只能作为可修正假设，不能作为心理诊断'],
    ['防御机制线索', '回避隔离、投射、合理化或反向形成的原话和触发场景'],
    ['冲突应对模式', '积极沟通、暂停后修复、冷处理、转移或直接回避的重复表现'],
    ['安全感线索', '对确定性、空间、承诺和边界的明确表达'],
    ['相反证据', '会推翻当前依恋假设的行为或对话']
  ]],
  ['coreNeeds', '核心心理需求与情感缺口', 'model', [
    ['核心需求候选', '从安全确定、肯定认可、情感同频、尊重支持、被需要、亲密陪伴等需求中选最多三项'],
    ['未满足需求线索', '需求出现时的具体情境、请求或失望，不把沉默解释为缺口'],
    ['情绪回应偏好', '更需要共情、倾听、解决问题、空间或行动支持的对话证据'],
    ['支持边界', '对方接受或拒绝建议、追问、陪伴和安慰的明确信号'],
    ['需求置信度与限制', '说明证据数量、时间范围和未观察到的部分']
  ]],
  ['languagePatterns', '聊天行为与语言模式', 'observe', [
    ['回复节奏', '按时间段记录回复延迟和波动，避免把忙碌或平台差异当态度'],
    ['语气与标点', '嗯、哦、嗯嗯、问号、感叹号等的频率和上下文，不能单独判定敷衍或暧昧'],
    ['高频话题与能量焦点', '反复出现的人、事、压力和兴趣主题'],
    ['表情与媒介风格', '表情包、语音、图片或短句的使用模式；没有数据就标记未观察'],
    ['自我披露深度', '是否分享脆弱、尴尬、私密经历以及对方的回应'],
    ['对话开启与收束方式', '开启新话题、追问、收束或留出下次入口的行为']
  ]],
  ['valuesLoveLanguage', '生活脚本、价值观与爱的语言', 'model', [
    ['爱的语言线索', '肯定言辞、高质量陪伴、礼物、服务行动或身体接触只能依据明确表达或重复行为'],
    ['价值观线索', '工作、消费、家庭、时间、承诺和公平等话题中的原话'],
    ['核心焦虑线索', '孤独、被否定、失控、平庸或其他由对方明确表达的担忧'],
    ['生活轨迹与约束', '工作、学习、家庭、健康和时间安排对关系互动的实际影响'],
    ['人格工具参考', 'MBTI等自述或测试结果只能作为本人提供的参考，不用于推断依恋或决定策略']
  ]],
  ['riskSignals', '危险信号与止损指标', 'observe', [
    ['持续性敷衍', '短回复、表情或不接话的比例和持续时间，同时记录正常互动反例'],
    ['单向索取', '只在需要帮助或情绪宣泄时联系的可观测模式，避免用单次事件下结论'],
    ['边界尊重', '迟到、爽约、贬低、施压、隐私和拒绝是否被尊重的具体事件'],
    ['言行一致性', '关于重要信息、邀约、承诺和关系态度的可核对差异'],
    ['关系不确定性处理', '是否长期回避定义、同时要求亲密资源或明确表示不愿进入关系'],
    ['安全优先提醒', '出现威胁、控制、羞辱、跟踪、强迫或恐惧时，建议暂停推进并寻求支持'],
    ['风险等级与依据', '低、中、高或样本不足，必须列出事件、频率和反证']
  ]],
  ['actionMap', '从画像到行动地图', 'model', [
    ['核心诊断', '一句可修正的关系假设，必须同时写证据、置信度和不确定性'],
    ['立即停止', '用户需要停止的追问、过度发起、说教或越界行为，只基于当前证据'],
    ['立即开始', '匹配节奏、共情、清晰邀约、表达边界或邀请对等披露等可执行动作'],
    ['场景话术', '冷淡、分享成就、邀约被拒、冲突修复等场景的多种尊重式草稿'],
    ['关系路线图', '下一步是增加深度、安排见面、澄清关系、暂停观察或退出，并写触发条件'],
    ['用户边界与目标', '用户自己愿意投入的时间、可接受的关系和不愿承受的行为']
  ]]
];

const EXTRA_FIELDS = {
  relationshipDynamics: ['主动开启话题类型', '主动邀约次数', '邀约兑现率', '取消或改期模式', '双方追问比例', '未回应后的重新联系', '互动高峰时段', '互动低谷时段', '线下见面频率', '承诺兑现线索', '关系定义谈话', '关系变化时间线'],
  attachmentDefense: ['靠近后的退缩', '被拒后的反应', '寻求确认方式', '独处需求表达', '冲突触发点', '暂停沟通时长', '重新连接方式', '道歉与修复', '对承诺的反应', '对失望的表达', '情绪调节方式', '替代解释'],
  coreNeeds: ['安全需求线索', '确定需求线索', '认可需求线索', '同频需求线索', '尊重需求线索', '支持需求线索', '被需要线索', '陪伴需求线索', '自主需求线索', '胜任需求线索', '联结需求线索', '需求冲突'],
  languagePatterns: ['平均回复字符', '回复字符波动', '短回复比例', '长回复比例', '开放式问题比例', '追问比例', '第一人称使用', '情绪词线索', '积极词线索', '消极词线索', '深夜互动差异', '工作日周末差异'],
  valuesLoveLanguage: ['肯定言辞例子', '陪伴偏好例子', '行动支持例子', '礼物偏好例子', '身体接触边界', '公平观线索', '效率观线索', '家庭观线索', '消费观线索', '工作观线索', '承诺观线索', '自我成长线索'],
  riskSignals: ['单字回复窗口', '表情回复窗口', '主动断话窗口', '索取后互动变化', '爽约事件', '贬低事件', '控制行为事件', '监控行为事件', '威胁行为事件', '隔离行为事件', '强迫行为事件', '安全支持需要'],
  actionMap: ['诊断证据', '诊断反证', '停止行为依据', '开始行为依据', '共情话术', '边界话术', '明确邀约话术', '拒绝后话术', '冲突修复话术', '观察周期', '推进条件', '暂停条件']
};

const TEMPLATE = GROUPS.map(([id, section, method, fields]) => ({
  id,
  section,
  label: section,
    fields: [...fields, ...(EXTRA_FIELDS[id] || []).map(label => [label, '仅在跨多次互动中有可核对线索时记录，说明样本范围和反例。'])].map(([label, description], index) => ({
    id: `${id}:${label}`,
    section,
    label,
    aliases: [],
    description,
    applicable: method === 'owner' ? 'owner' : 'personal',
    method,
    example: method === 'observe' ? '记录可核对的聊天行为、时间范围和反例。' : '只在有多条相互印证的线索时提出可修正假设。',
    priority: index < 2 ? 1 : index < 4 ? 2 : 3
  }))
}));

const COMPATIBLE_SECTIONS = new Set(['基础身份', '沟通偏好', '社交目的及策略', '行为意向', '边界', '关系阶段']);

function flatten(profile, entries = []) {
  for (const [key, value] of Object.entries(profile || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) flatten(value, entries);
    else entries.push([key, value]);
  }
  return entries;
}

function profileGaps(profile = {}, skipped = {}) {
  const entries = flatten(profile);
  const skippedIds = new Set(Array.isArray(skipped) ? skipped : []);
  const gaps = TEMPLATE.flatMap(group => group.fields).map(field => {
    const values = entries.filter(([key]) => key === field.label).map(([, value]) => String(value ?? '').trim());
    const refused = values.some(value => /不愿|不想|不方便|暂不/.test(value));
    const known = values.some(value => value && !/^(未知|不详|待确认|待了解|暂无|未填写|不确定|null|undefined)$/i.test(value));
    const state = skippedIds.has(field.id) || refused ? 'skipped' : known ? 'known' : 'missing';
    return { ...field, state, eligible: state === 'missing' && field.method === 'owner' };
  }).sort((left, right) => left.priority - right.priority);
  const legacy = [
    ['基础身份', '所在城市', 'personal'], ['基础身份', '所在地', 'personal'], ['基础身份', '家庭情况', 'personal'], ['基础身份', '关系类型', 'business'],
    ['沟通偏好', '周末安排', 'personal'], ['沟通偏好', '周末偏好', 'personal'], ['行为意向', '音乐', 'personal'], ['行为意向', '游戏', 'personal']
  ].map(([section, label, applicable]) => {
    const values = entries.filter(([key]) => key === label || label === '所在城市' && key === '所在地').map(([, value]) => String(value ?? '').trim());
    const known = values.some(value => value && !/^(未知|不详|待确认|暂无|未填写|不确定|null|undefined)$/i.test(value));
    const refused = values.some(value => /不愿|不想|不方便|暂不/.test(value));
    const state = skippedIds.has(`interests:${label}`) || skippedIds.has(`${section}:${label}`) || refused ? 'skipped' : known ? 'known' : 'missing';
    const eligible = applicable === 'business' ? /客户|合作|项目/.test(values.join(' ')) : state === 'missing' && label !== '游戏';
    return { id: label === '游戏' ? 'interests:游戏' : `${section}:${label}`, section, label, aliases: [], description: '兼容旧资料的迁移字段；新画像不再生成该字段。', example: '迁移旧资料后请在新的恋爱情感画像中重新核对。', applicable, method: 'legacy', priority: 9, state, eligible };
  });
  return [...gaps, ...legacy];
}

function mergeProfile(current = {}, patch = {}) {
  const merged = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    merged[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? mergeProfile(current[key] && typeof current[key] === 'object' ? current[key] : {}, value)
      : value;
  }
  return merged;
}

function hasProfileValue(profile, section, name, value) {
  const field = TEMPLATE.find(group => group.section === section)?.fields.find(item => item.label === name);
  const names = new Set(field ? [field.label, ...field.aliases] : [name]);
  const normalize = text => String(text ?? '').replace(/\s+/g, '').toLowerCase();
  return flatten(profile).some(([key, known]) => names.has(key) && normalize(known) === normalize(value));
}

function isProfileSection(section) {
  return TEMPLATE.some(group => group.section === section) || COMPATIBLE_SECTIONS.has(section);
}

// 低样本说明不是知识：它只说明「这一批没看到」，不说明「不知道」。
// 画像是一批批攒的，后一批往往只有几条消息；允许它覆盖，就会看到
// 「读了 1000 条消息，条目还写着样本不足」。所以这类值只能填空字段，不能盖掉实质结论。
const LOW_SAMPLE_VALUE = /样本不足|样本过小|样本有限|样本较少|样本过少|样本仅|资料不足|证据不足|依据不足|数据不足|信息不足|不足以判断|无法判断|各\d+样本|仅\d+次会话|单次会话|仅\d+条消息|待补充/;
function isLowSampleProfileValue(value) {
  return LOW_SAMPLE_VALUE.test(String(value || '').trim());
}

module.exports = { TEMPLATE, profileGaps, mergeProfile, hasProfileValue, isProfileSection, isLowSampleProfileValue };
