'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pelican-memory-'));
process.env.XIAOTIHU_DATA_DIR = directory;
const chat = require('../core/memory/chat-db');
const archive = require('../core/memory/archive');
let memory = require('../core/memory/chat-memory');
const { readIntents, saveIntents } = require('../core/memory/stores/intents');
const { confirmIntent } = require('../core/engine/intent-actions');
const { TEMPLATE, profileGaps, mergeProfile } = require('../core/memory/profile-template');
const config = { selfNicknames: ['我'], profileAutoUpdate: { enabled: false }, engine: { smallModel: 'small-test' } };
const complete = async () => ({ ok: true, text: JSON.stringify({ summary: '对方分享了周末计划，我回应下次一起出游。', topics: ['周末安排', '后续邀约'] }) });
const message = (content, ts = new Date().toISOString(), name = '联系人') => ({ name, ts, type: 'text', content });
async function drain(jobId, completion = complete, activeConfig = config) {
  for (let round = 0; round < 100; round++) {
    const job = chat.db.prepare('SELECT * FROM memory_job WHERE id=?').get(jobId);
    if (!job || job.status === 'idle') return;
    assert.equal(await memory.processOnce({ config: activeConfig, complete: completion, jobId }), true, chat.db.prepare('SELECT error FROM memory_job WHERE id=?').get(jobId)?.error);
  }
  assert.fail('任务没有完成');
}
after(() => { chat.db.close(); fs.rmSync(directory, { recursive: true, force: true }); });

test('参考模板完整、别名和拒绝状态匹配，商务及用户策略不作为普通缺口', () => {
  assert.equal(TEMPLATE.length, 7);
  const fields = TEMPLATE.flatMap((group) => group.fields);
  assert.ok(fields.length > 110);
  assert.equal(new Set(fields.map((field) => field.id)).size, fields.length);
  assert.ok(fields.every((field) => field.description && field.example && Array.isArray(field.aliases)));
  const gaps = profileGaps({ 基础身份: { 所在地: '杭州', 家庭情况: '不愿透露' }, 行为意向: { 周末偏好: '未知', 音乐: '不适用' } }, ['interests:游戏']);
  assert.equal(gaps.find((field) => field.label === '所在城市').state, 'known');
  assert.equal(gaps.find((field) => field.label === '家庭情况').state, 'skipped');
  assert.equal(gaps.find((field) => field.label === '周末安排').eligible, true);
  assert.equal(gaps.find((field) => field.label === '音乐').eligible, false);
  assert.equal(gaps.find((field) => field.label === '游戏').eligible, false);
  assert.ok(!gaps.some((field) => field.applicable !== 'personal' && field.eligible));
  assert.ok(profileGaps({ 基础身份: { 关系类型: '客户' } }).some((field) => field.applicable === 'business' && field.eligible));
  assert.deepEqual(mergeProfile({ 基础身份: { 城市: '手动城市', 职业: '旧值' } }, { 基础身份: { 职业: '新值' } }), { 基础身份: { 城市: '手动城市', 职业: '新值' } });
});

test('补齐超过500条冷库和热库，按消息分块，重复导入不重新登记任务', async () => {
  const rows = Array.from({ length: 620 }, (_, index) => message('旧话题' + index + '内容'.repeat(45), '2025-01-01T10:00:00.000Z'));
  assert.equal(chat.ingestMessages('全量', rows), 620);
  chat.archiveExpired();
  assert.equal(archive.all('全量').length, 620);
  assert.equal(chat.ingestMessages('全量', [message('新聊天')]), 1);
  memory.initialize();
  const id = 'summary-' + chat.getMember('全量').id;
  let calls = 0;
  await drain(id, async (messages, options) => {
    calls++;
    assert.equal(options.model, 'small-test');
    assert.ok(messages[0].content.length < 14000);
    return complete();
  });
  assert.ok(calls > 5);
  assert.equal(chat.getMember('全量').chatSummary.messageCount, 621);
  assert.equal([...chat.historyPages('全量', 17)].flat().length, 621);
  assert.equal(chat.allMessages('全量').total, 621);
  const before = chat.db.prepare('SELECT * FROM memory_job WHERE id=?').get(id);
  assert.equal(chat.ingestMessages('全量', rows), 0);
  assert.deepEqual(chat.db.prepare('SELECT * FROM memory_job WHERE id=?').get(id), before);
  const first = archive.list('全量', { limit: 100 });
  const next = archive.list('全量', { before: first[0].ts, beforeId: first[0].id, limit: 100 });
  assert.equal(next.length, 100);
  assert.ok(next.at(-1).id < first[0].id);
});

test('处理中新增消息留到下一轮，旧总结原子替换，失败保留并有限重试', async () => {
  chat.ingestMessages('增量', [message('第一条')]);
  const id = 'summary-' + chat.getMember('增量').id;
  await memory.processOnce({ config, jobId: id, complete: async () => {
    chat.ingestMessages('增量', [message('处理中新增')]);
    return complete();
  } });
  assert.equal(chat.getMember('增量').chatSummary.messageCount, 1);
  assert.equal(memory.getStatus('增量').jobs[0].remaining, 1);
  await drain(id);
  assert.equal(chat.getMember('增量').chatSummary.messageCount, 2);
  const saved = chat.getMember('增量').chatSummary;
  chat.ingestMessages('增量', [message('失败后再来')]);
  const failed = async () => ({ ok: false, error: '测试服务暂不可用' });
  for (const offset of [0, 61000, 400000]) await memory.processOnce({ config, jobId: id, complete: failed, now: Date.now() + offset });
  assert.equal(memory.getStatus('增量').jobs[0].status, 'failed');
  assert.deepEqual(chat.getMember('增量').chatSummary, saved);
  assert.equal(memory.getStatus('增量').jobs[0].remaining, 1);
  memory.requestJob('增量');
  await drain(id);
  assert.equal(chat.getMember('增量').chatSummary.messageCount, 3);
});

test('余额不足不是「记录坏了」：队列保持 pending、不累计失败次数，只把重试推远', async () => {
  chat.ingestMessages('欠费', [message('第一条')]);
  const id = 'summary-' + chat.getMember('欠费').id;
  const billing = async () => ({ ok: false, error: '模型账户余额不足，请到模型服务商充值后再试。', billing: true });
  await memory.processOnce({ config, jobId: id, complete: billing });
  const paused = memory.getStatus('欠费').jobs[0];
  assert.equal(paused.status, 'pending', '账户问题不该把任务打成失败');
  assert.equal(paused.attempts, 0, '不该消耗重试次数');
  assert.match(paused.error, /余额不足/);
  assert.match(paused.error, /自动重试/);
  assert.equal(paused.remaining, 1, '排队里的消息一条都不该丢');

  // 冷却期（一分钟）里不该再打模型（否则每个联系人都要撞一次 402）
  let calls = 0;
  await memory.processOnce({ config, jobId: id, complete: async () => { calls++; return complete(); }, now: Date.now() + 30000 });
  assert.equal(calls, 0, '冷却期内不该再请求模型');

  // 充值之后（过了冷却期）自己接上
  await memory.processOnce({ config, jobId: id, complete: async () => { calls++; return complete(); }, now: Date.now() + 90000 });
  assert.equal(calls, 1);
  assert.equal(memory.getStatus('欠费').jobs[0].remaining, 0);
});

test('充值后重启：余额问题停下的队列立刻恢复，不用等冷却期也不用一个个点重试', async () => {
  chat.ingestMessages('充值后', [message('等我')]);
  const pendingId = 'summary-' + chat.getMember('充值后').id;
  chat.db.prepare("UPDATE memory_job SET status='pending',retry_at=?,error=? WHERE id=?")
    .run(new Date(Date.now() + 600000).toISOString(), '模型账户余额不足，请到模型服务商充值后再试。 队列先停一会儿，一分钟后自动重试。', pendingId);

  chat.ingestMessages('旧版本', [message('也等我')]);
  const failedId = 'summary-' + chat.getMember('旧版本').id;
  chat.db.prepare("UPDATE memory_job SET status='failed',attempts=3,error=? WHERE id=?")
    .run('模型服务返回 402：{"error":{"message":"Insufficient Balance"}}', failedId);

  // 模拟重启：模块重新加载，initialize() 再跑一次
  delete require.cache[require.resolve('../core/memory/chat-memory')];
  memory = require('../core/memory/chat-memory');
  memory.initialize();

  const pendingRow = chat.db.prepare('SELECT status,retry_at FROM memory_job WHERE id=?').get(pendingId);
  assert.equal(pendingRow.status, 'pending');
  assert.equal(pendingRow.retry_at, '', '充值后重启应当立刻可被领取');
  // 旧版本留下的「失败」也要捞回来，不然 15 个联系人要一个个点
  const failedRow = chat.db.prepare('SELECT status,attempts FROM memory_job WHERE id=?').get(failedId);
  assert.equal(failedRow.status, 'pending');
  assert.equal(failedRow.attempts, 0);
});

test('重启恢复 running 任务，清空及删除清除派生状态，空消息返回可操作错误', async () => {
  chat.ingestMessages('恢复', [message('未处理')]);
  const id = 'summary-' + chat.getMember('恢复').id;
  chat.db.prepare("UPDATE memory_job SET status='running' WHERE id=?").run(id);
  delete require.cache[require.resolve('../core/memory/chat-memory')];
  memory = require('../core/memory/chat-memory');
  memory.initialize();
  assert.equal(memory.getStatus('恢复').jobs[0].status, 'pending');
  await drain(id);
  chat.clearMemberMessages('恢复');
  assert.deepEqual(memory.getStatus('恢复'), { chatSummary: {}, profile: {}, profileMeta: {}, jobs: [] });
  assert.throws(() => memory.requestJob('恢复'), /请先导入/);
  const memberId = chat.getMember('全量').id;
  chat.deleteMember('全量');
  assert.equal(archive.exists('全量'), false);
  assert.equal(chat.db.prepare('SELECT COUNT(*) AS total FROM memory_queue WHERE member_id=?').get(memberId).total, 0);
});

test('画像仅使用对方原话、去重并自动按板块字段合并', async () => {
  chat.ingestMessages('画像', [message('我喜欢散步', undefined, '画像'), message('我喜欢游泳', undefined, '我')]);
  chat.updateMember('画像', { profile: { 行为意向: { 饮品: '手动记录咖啡' } } });
  const id = memory.requestJob('画像', 'profile').jobId;
  const analysis = async (messages) => {
    assert.equal(messages[0].role, 'system');
    assert.equal(messages[1].role, 'user');
    assert.ok(!messages.some((entry) => entry.content.includes('我喜欢游泳')));
    const seq = [...messages[1].content.matchAll(/\[(\d+)\] [^\n]+/g)].map((match) => Number(match[1]));
    const ownerSeq = chat.db.prepare("SELECT seq FROM memory_queue WHERE member_id=? AND kind='profile' AND sender='我'").get(chat.getMember('画像').id).seq;
    return { ok: true, text: JSON.stringify({ candidates: [
      { section: '行为意向', field: '运动', value: '散步', messageIds: [seq[0]], confidence: 0.9 },
      { section: '行为意向', field: '运动', value: '游泳', messageIds: [ownerSeq], confidence: 1 },
      { section: '行为意向', field: '混合依据', value: '散步、游泳', messageIds: [seq[0], ownerSeq], confidence: 1 },
      { section: '基础身份', field: '虚构依据', value: '开发者', messageIds: [seq[0], 999999], confidence: 1 },
      { section: '社交目的及策略', field: '目的', value: '越界', messageIds: [seq[0]] }
    ] }) };
  };
  await drain(id, analysis);
  assert.equal(chat.getMember('画像').profile.行为意向.运动, '散步');
  let intents = readIntents().filter((item) => item.contact === '画像');
  assert.equal(intents.length, 1);
  assert.equal(intents[0].status, 'confirmed');
  assert.equal(memory.getStatus('画像').jobs.find(job => job.kind === 'profile').intentStatus, 'confirmed');
  assert.equal(intents[0].profilePatch.行为意向.运动, '散步');
  assert.deepEqual(intents[0].profilePatch, { 行为意向: { 运动: '散步' } });
  assert.equal(intents[0].evidence[0].evidence[0].text, '我喜欢散步');
  memory.requestJob('画像', 'profile');
  await drain(id, analysis);
  assert.equal(readIntents().filter((item) => item.contact === '画像').length, 1);
  const confirmed = await confirmIntent(intents[0].id);
  assert.equal(confirmed.status, 409);
  assert.deepEqual(chat.getMember('画像').profile.行为意向, { 饮品: '手动记录咖啡', 运动: '散步' });
  const rejected = { ...intents[0], id: 'rejected', status: 'rejected', profilePatch: { 行为意向: { 运动: '跳舞' } } };
  saveIntents([...readIntents(), rejected]);
  assert.equal(chat.getMember('画像').profile.行为意向.运动, '散步');
});

test('画像输入只接受联系人明确身份，支持备注、平台标识和历史昵称，并排除本人及未知发送者', async () => {
  chat.ingestMessages('身份昵称', [
    message('我喜欢散步', undefined, ' 身份昵称 '),
    message('我喜欢电影', undefined, '身份备注'),
    message('我在杭州', undefined, '旧昵称'),
    message('我是医学实习生', undefined, 'wxid-profile'),
    message('我开发 AI 产品', undefined, ' 本人 '),
    message('我经常去酒吧', undefined, '未知发送者')
  ]);
  const member = chat.updateMember('身份昵称', { remark: '身份备注', profile: { 基础身份: { 职业: '旧画像误记用户的开发经历' } } });
  chat.db.prepare('UPDATE member SET platform_id=? WHERE id=?').run('wxid-profile', member.id);
  const alias = chat.db.prepare('INSERT INTO member_name_history(member_id,name,start_ts) VALUES(?,?,?)');
  alias.run(member.id, '旧昵称', '2025-01-01');
  alias.run(member.id, '本人', '2025-01-01');
  const id = memory.requestJob('身份备注', 'profile').jobId;
  let calls = 0;
  assert.equal(await memory.processOnce({ config: { ...config, selfNicknames: ['本人'] }, jobId: id, complete: async (messages) => {
    const prompt = messages.map((entry) => entry.content).join('\n');
    // 画像跑完后还有一次「行动地图」调用，这里只关心分片那次
    if (prompt.includes('多批聊天累积而成')) return { ok: true, text: JSON.stringify({ assessment: { diagnosis: '整份画像的判断', relationshipStage: '暧昧期' } }) };
    calls++;
    assert.ok(prompt.includes('身份昵称') && prompt.includes('身份备注'));
    assert.ok(!prompt.includes('我开发 AI 产品'));
    assert.ok(!prompt.includes('我经常去酒吧'));
    assert.ok(!prompt.includes('旧画像误记用户的开发经历'));
    const seq = [...messages[1].content.matchAll(/\[(\d+)\] /g)].map((match) => Number(match[1]));
    assert.equal(seq.length, 4);
    return { ok: true, text: JSON.stringify({ candidates: [
      { section: '行为意向', field: '运动', value: '散步', messageIds: [seq[0]], confidence: 0.9 },
      { section: '行为意向', field: '影视', value: '电影', messageIds: [seq[1]], confidence: 0.9 },
      { section: '基础身份', field: '所在城市', value: '杭州', messageIds: [seq[2]], confidence: 0.9 },
      { section: '基础身份', field: '职业/学业', value: '医学实习中', messageIds: [seq[3]], confidence: 0.9 }
    ] }) };
  } }), true);
  assert.equal(calls, 1);
  assert.equal(memory.getStatus('身份昵称').jobs.find((job) => job.kind === 'profile').status, 'idle');
  assert.deepEqual(readIntents().find((item) => item.contact === '身份昵称').profilePatch, {
    行为意向: { 运动: '散步', 影视: '电影' }, 基础身份: { 所在城市: '杭州', '职业/学业': '医学实习中' }
  });
});

test('仅本人或未知发送者的画像任务不调用模型，队列仍正常完成', async () => {
  chat.ingestMessages('无对方消息', [message('我正在实习', undefined, '我'), message('我喜欢音乐', undefined, '路人')]);
  const id = memory.requestJob('无对方消息', 'profile').jobId;
  await drain(id, async () => assert.fail('无联系人消息时不应调用模型'));
  const status = memory.getStatus('无对方消息').jobs.find((job) => job.kind === 'profile');
  assert.equal(status.status, 'idle');
  assert.equal(status.remaining, 0);
  assert.ok(!readIntents().some((item) => item.contact === '无对方消息'));
});

test('画像仅保存简短结论，冗长值和聊天依据被过滤，审核依据单独保留', async () => {
  chat.ingestMessages('结论画像', [message('我是临床医学专业的学生，现在正在实习，我生日是9月14日', '2026-09-14T10:00:00.000Z', '结论画像')]);
  chat.updateMember('结论画像', { profile: { 基础身份: { 所在城市: '手动记录上海' } } });
  const id = memory.requestJob('结论画像', 'profile').jobId;
  await drain(id, async (messages) => {
    const seq = Number(messages[1].content.match(/\[(\d+)\] /)[1]);
    return { ok: true, text: JSON.stringify({ candidates: [
      { section: '基础身份', field: '职业/学业', value: ' 学生/医学方向/实习中 ', messageIds: [seq, seq], confidence: 0.95 },
      { section: '基础身份', field: '生日', value: '09-14', messageIds: [seq], confidence: 0.9 },
      { section: '基础身份', field: '冗长职业', value: '职业信息'.repeat(20), messageIds: [seq] },
      { section: '基础身份', field: '叙述职业', value: '2026-09-14提到正在骨科实习', messageIds: [seq] },
      { section: '基础身份', field: '引用依据', value: '学生；依据：在聊天中自述', messageIds: [seq] },
      { section: '基础身份', field: ' __proto__ ', value: '错误字段', messageIds: [seq] }
    ] }) };
  });
  const intent = readIntents().find((item) => item.contact === '结论画像');
  assert.deepEqual(intent.profilePatch, { 基础身份: { '职业/学业': '学生/医学方向/实习中', 生日: '09-14' } });
  assert.equal(intent.evidence[0].evidence.length, 1);
  assert.equal(intent.evidence[0].evidence[0].ts, '2026-09-14T10:00:00.000Z');
  assert.ok(intent.detail.includes('临床医学专业的学生'));
  assert.equal(chat.getMember('结论画像').profile.基础身份['职业/学业'], '学生/医学方向/实习中');
  assert.equal((await confirmIntent(intent.id)).status, 409);
  assert.deepEqual(chat.getMember('结论画像').profile.基础身份, { 所在城市: '手动记录上海', '职业/学业': '学生/医学方向/实习中', 生日: '09-14' });
});

test('后一批只有几条消息时，低样本结论盖不掉之前读到的实质结论', async () => {
  chat.ingestMessages('累积画像', [message('我们今晚聊得挺好'), message('下次一起看电影吧', undefined, '累积画像')]);
  const first = memory.requestJob('累积画像', 'profile').jobId;
  await drain(first, async (messages) => {
    const seq = Number(messages[1].content.match(/\[(\d+)\] /)[1]);
    return { ok: true, text: JSON.stringify({ candidates: [
      { section: '关系动力学与权力格局', field: '关系阶段', value: '暧昧期', messageIds: [seq], confidence: 0.6 },
      { section: '关系动力学与权力格局', field: '投入对称性', value: '双方轮流开启话题，投入基本对等', messageIds: [seq], confidence: 0.6 },
      { section: '关系动力学与权力格局', field: '主动发起比例', value: '双方接近对半，用户略多', messageIds: [seq], confidence: 0.6 },
      { section: '依恋与防御线索', field: '依恋维度', value: '线索：被拒后仍表达想念', messageIds: [seq], confidence: 0.5 }
    ] }) };
  });
  assert.equal(chat.getMember('累积画像').profile['关系动力学与权力格局']['关系阶段'], '暧昧期');

  // 后来只多了一条消息：这一批很小，模型会把长线字段写成「样本不足」「样本过小」
  chat.ingestMessages('累积画像', [message('嗯嗯', undefined, '累积画像')]);
  const second = memory.requestJob('累积画像', 'profile').jobId;
  await drain(second, async (messages) => {
    const prompt = messages.map((entry) => entry.content).join('\n');
    // 只告诉它「这些字段已经填过了」，不把旧值喂回去（否则等于拿自己的结论当证据）
    assert.ok(prompt.includes('关系阶段'), '应当提示这个字段已有结论');
    assert.ok(!prompt.includes('被拒后仍表达想念'), '旧值不该回灌给模型');
    const seq = Number(messages[1].content.match(/\[(\d+)\] /)[1]);
    return { ok: true, text: JSON.stringify({ candidates: [
      { section: '关系动力学与权力格局', field: '关系阶段', value: '样本不足（仅1次会话6条消息）', messageIds: [seq], confidence: 0.3 },
      { section: '关系动力学与权力格局', field: '投入对称性', value: '消息5:1、字符71:6，明显不对称但样本过小', messageIds: [seq], confidence: 0.3 },
      { section: '关系动力学与权力格局', field: '主动发起比例', value: '联系人发起1次，用户0次（样本仅1次）', messageIds: [seq], confidence: 0.3 },
      { section: '依恋与防御线索', field: '依恋维度', value: '样本不足', messageIds: [seq], confidence: 0.2 }
    ] }) };
  });

  const profile = chat.getMember('累积画像').profile;
  assert.equal(profile['关系动力学与权力格局']['关系阶段'], '暧昧期', '更小的分片不能把结论降级成样本不足');
  assert.equal(profile['关系动力学与权力格局']['投入对称性'], '双方轮流开启话题，投入基本对等', '带「样本过小」的局部数字也不能顶掉已有结论');
  assert.equal(profile['关系动力学与权力格局']['主动发起比例'], '双方接近对半，用户略多', '只覆盖了一批消息的比例不能顶掉全量结论');
  assert.equal(profile['依恋与防御线索']['依恋维度'], '线索：被拒后仍表达想念');
});

test('模型在 JSON 后面多说几句也能落库，不把整批任务判失败', async () => {
  chat.ingestMessages('尾部说明', [message('我最近在学吉他', undefined, '尾部说明')]);
  const id = memory.requestJob('尾部说明', 'profile').jobId;
  await drain(id, async (messages) => {
    const seq = Number(messages[1].content.match(/\[(\d+)\] /)[1]);
    const json = JSON.stringify({ candidates: [{ section: '行为意向', field: '乐器', value: '正在学吉他', messageIds: [seq], confidence: 0.8 }] });
    // 真实出现过的形状：JSON 后面跟一段解释
    return { ok: true, text: `${json}\n\n补充说明：以上结论基于单条消息，仅供参考。` };
  });
  const status = memory.getStatus('尾部说明').jobs.find((job) => job.kind === 'profile');
  assert.equal(status.status, 'idle', '不该因为尾部文字把任务打成失败');
  assert.equal(chat.getMember('尾部说明').profile.行为意向.乐器, '正在学吉他');
});

test('画像分片并行调用模型，并按消息先后合并结论', async () => {
  const rows = [];
  for (let index = 0; index < 600; index++) {
    rows.push(message(`第${index}条：今天聊了很多关于实习和考试的事，也说到周末想一起去看电影。`, undefined, '并行画像'));
  }
  chat.ingestMessages('并行画像', rows);
  const id = memory.requestJob('并行画像', 'profile').jobId;
  const parallelConfig = { ...config, memory: { profileConcurrency: 3 } };
  let inFlight = 0;
  let peak = 0;
  const firstSeqs = [];
  await drain(id, async (messages) => {
    const full = messages.map((entry) => String(entry?.content || '')).join('\n');
    if (full.includes('多批聊天累积而成')) return { ok: true, text: JSON.stringify({ assessment: { diagnosis: '整体判断', relationshipStage: '暧昧期' } }) };
    const transcript = String(messages[1]?.content || '');
    const seqs = [...transcript.matchAll(/\[(\d+)\] /g)].map((match) => Number(match[1]));
    const first = Math.min(...seqs);
    firstSeqs.push(first);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return { ok: true, text: JSON.stringify({ candidates: [
      { section: '关系动力学与权力格局', field: '关系阶段', value: `第${first}条起`, messageIds: [seqs[0]], confidence: 0.6 }
    ] }) };
  }, parallelConfig);
  assert.ok(peak >= 2, `画像分片应当并发调用模型（实际峰值 ${peak}）`);
  const profile = chat.getMember('并行画像').profile;
  const lastSeq = Math.max(...firstSeqs);
  assert.equal(profile['关系动力学与权力格局']['关系阶段'], `第${lastSeq}条起`, '最后一片的结论应当胜出');
});

test('并行分片里有一片失败：跑成的照常出队，失败的那片留着重试', async () => {
  const rows = [];
  for (let index = 0; index < 600; index++) {
    rows.push(message(`第${index}条：今天聊了很多关于实习和考试的事，也说到周末想一起去看电影。`, undefined, '并行失败'));
  }
  chat.ingestMessages('并行失败', rows);
  const id = memory.requestJob('并行失败', 'profile').jobId;
  const parallelConfig = { ...config, memory: { profileConcurrency: 3 } };
  let calls = 0;
  await memory.processOnce({ config: parallelConfig, jobId: id, complete: async (messages) => {
    if (String(messages[0]?.content || '').includes('多批聊天累积而成')) return { ok: true, text: JSON.stringify({ assessment: {} }) };
    calls += 1;
    if (calls === 2) return { ok: false, error: '这一片模型报错了' };
    return { ok: true, text: JSON.stringify({ candidates: [] }) };
  } });
  const job = memory.getStatus('并行失败').jobs.find((item) => item.kind === 'profile');
  assert.equal(calls, 3, '应当并行跑三片');
  assert.equal(job.status, 'pending');
  assert.equal(job.attempts, 1, '失败要记一次，下一轮只重做剩下的');
  assert.ok(job.remaining > 0 && job.remaining < 600, `失败的那片消息应当留在队列里（剩 ${job.remaining}）`);
});

test('模型把结果包了一层也能认出来，不会当成「没有候选」', async () => {
  chat.ingestMessages('包裹结果', [message('我最近在看演出', undefined, '包裹结果')]);
  const id = memory.requestJob('包裹结果', 'profile').jobId;
  await drain(id, async (messages) => {
    const seq = Number(messages[1].content.match(/\[(\d+)\] /)[1]);
    return { ok: true, text: JSON.stringify({ result: { candidates: [{ section: '行为意向', field: '爱好', value: '常看演出', messageIds: [seq], confidence: 0.7 }] } }) };
  });
  assert.equal(chat.getMember('包裹结果').profile.行为意向.爱好, '常看演出');
});

test('模型输出被截断时只处理这一片的一半，剩下的下一轮再来', async () => {
  const rows = [];
  for (let index = 0; index < 20; index++) rows.push(message(`第${index}条：随便说点日常`, undefined, '截断画像'));
  chat.ingestMessages('截断画像', rows);
  const id = memory.requestJob('截断画像', 'profile').jobId;
  let calls = 0;
  const sizes = [];
  await memory.processOnce({ config, jobId: id, complete: async (messages) => {
    calls += 1;
    sizes.push([...String(messages[1].content).matchAll(/\[(\d+)\] /g)].length);
    if (calls === 1) return { ok: true, text: '{"candidates":[', raw: { choices: [{ finish_reason: 'length' }] } };
    return { ok: true, text: JSON.stringify({ candidates: [] }), raw: { choices: [{ finish_reason: 'stop' }] } };
  } });
  assert.equal(calls, 2, '截断后应当用一半消息再试一次');
  assert.ok(sizes[1] < sizes[0], `第二次只该带一半消息（${sizes.join(' → ')}）`);
  const job = memory.getStatus('截断画像').jobs.find((item) => item.kind === 'profile');
  assert.ok(job.remaining > 0, '没处理的那一半应当留在队列里');
  assert.equal(job.attempts, 0, '截断不算失败');
});

test('行动地图基于整份画像重新生成，不再跟着最后一个小分片走', async () => {
  const rows = [];
  for (let index = 0; index < 600; index++) rows.push(message(`第${index}条：今天聊了很多工作和考试的事。`, undefined, '行动地图'));
  chat.ingestMessages('行动地图', rows);
  const id = memory.requestJob('行动地图', 'profile').jobId;
  const parallelConfig = { ...config, memory: { profileConcurrency: 3 } };
  let actionMapCalls = 0;
  await drain(id, async (messages) => {
    const prompt = messages.map((entry) => entry.content).join('\n');
    if (prompt.includes('多批聊天累积而成')) {
      actionMapCalls += 1;
      // 行动地图的输入应当是整份画像，而不是某一片的几条消息
      assert.ok(!prompt.includes('仅 6 条消息'));
      return { ok: true, text: JSON.stringify({ assessment: {
        diagnosis: '整份画像：暧昧期，联系人持续主动', uncertainty: '', redLight: [], greenLight: ['持续主动'],
        scripts: ['这周我来定时间'], roadmap: '两周内把一次见面落地', relationshipStage: '暧昧期', relationshipStatus: '主动推进中'
      } }) };
    }
    const seq = Number(String(messages[1].content).match(/\[(\d+)\] /)[1]);
    return { ok: true, text: JSON.stringify({
      // 每个分片都会顺手给一个「本批」口径的评估——它不该成为最终的行动地图
      candidates: [{ section: '关系动力学与权力格局', field: '关系阶段', value: '暧昧期', messageIds: [seq], confidence: 0.6 }],
      assessment: { diagnosis: '本批仅 6 条消息，样本不足', relationshipStage: '样本不足' }
    }) };
  }, parallelConfig);
  assert.equal(actionMapCalls, 1, '整份画像跑完后应当单独生成一次行动地图');
  const analysis = chat.getMember('行动地图').profileMeta.relationshipAnalysis;
  assert.equal(analysis.diagnosis, '整份画像：暧昧期，联系人持续主动');
  assert.equal(analysis.relationshipStage, '暧昧期');
});

test('外层 JSON 写坏了也能救回里面的候选，不整批作废', async () => {
  chat.ingestMessages('坏JSON', [message('我在学吉他', undefined, '坏JSON'), message('周末去爬山', undefined, '坏JSON')]);
  const id = memory.requestJob('坏JSON', 'profile').jobId;
  await drain(id, async (messages) => {
    const full = messages.map((entry) => String(entry?.content || '')).join('\n');
    if (full.includes('多批聊天累积而成')) return { ok: true, text: JSON.stringify({ assessment: {} }) };
    const seqs = [...String(messages[1].content).matchAll(/\[(\d+)\] /g)].map((match) => Number(match[1]));
    // 外层少一个右括号（模型写到一半断了），但每条候选本身是完整的
    const first = `{"section":"行为意向","field":"爱好","value":"学吉他","messageIds":[${seqs[0]}],"groupIds":[],"confidence":0.8,"evidenceSummary":""}`;
    const second = `{"section":"行为意向","field":"周末","value":"爬山","messageIds":[${seqs[1]}],"groupIds":[],"confidence":0.8,"evidenceSummary":""}`;
    return { ok: true, text: `{"candidates":[${first},${second}` };
  });
  const profile = chat.getMember('坏JSON').profile;
  assert.equal(profile.行为意向.爱好, '学吉他', '外层坏了也要把能用的候选救回来');
  assert.equal(profile.行为意向.周末, '爬山');
  const job = memory.getStatus('坏JSON').jobs.find((item) => item.kind === 'profile');
  assert.equal(job.attempts, 0, '救回来了就不该记失败');
});

test('已排队画像自动载入且不确认其他意图，重复投递不覆盖后续手工编辑', () => {
  chat.ingestMessages('旧画像更新', [message('我喜欢足球', undefined, '旧画像更新')]);
  saveIntents([...readIntents(),
    { id: 'legacy-profile-auto', type: 'profile_update', contact: '旧画像更新', status: 'pending_confirm', profilePatch: { 行为意向: { 运动: '足球' } } },
    { id: 'keep-other-pending', type: 'reminder', status: 'pending_confirm' }
  ]);
  memory.deliverCandidates();
  assert.equal(chat.getMember('旧画像更新').profile.行为意向.运动, '足球');
  assert.equal(readIntents().find(item => item.id === 'legacy-profile-auto').status, 'confirmed');
  assert.equal(readIntents().find(item => item.id === 'keep-other-pending').status, 'pending_confirm');
  chat.updateMember('旧画像更新', { profile: { 行为意向: { 运动: '篮球' } } });
  memory.deliverCandidates();
  assert.equal(chat.getMember('旧画像更新').profile.行为意向.运动, '篮球');
});

test('自动画像只按7/30天、范围和变化生成，关闭时取消自动任务而保留手动任务', () => {
  for (const name of ['关心', '普通']) chat.ingestMessages(name, [message(name)]);
  chat.updateMember('关心', { important: true });
  const now = Date.now();
  chat.db.prepare('UPDATE memory_state SET last_profile_at=?').run(new Date(now - 8 * 86400000).toISOString());
  memory.scheduleProfiles({ profileAutoUpdate: { enabled: true, days: 30, scope: 'all' } }, now);
  assert.equal(memory.getStatus('关心').jobs.some((job) => job.kind === 'profile'), false);
  memory.scheduleProfiles({ profileAutoUpdate: { enabled: true, days: 7, scope: 'important' } }, now);
  assert.equal(memory.getStatus('关心').jobs.find((job) => job.kind === 'profile').status, 'pending');
  assert.equal(memory.getStatus('普通').jobs.some((job) => job.kind === 'profile'), false);
  memory.requestJob('普通', 'profile');
  memory.scheduleProfiles(config);
  assert.equal(memory.getStatus('关心').jobs.find((job) => job.kind === 'profile').status, 'idle');
  assert.equal(memory.getStatus('普通').jobs.find((job) => job.kind === 'profile').status, 'pending');
});

test('归档写入失败保留热数据；90天边界和失败重试不重复归档', () => {
  const now = Date.now();
  chat.ingestMessages('边界', [message('旧', new Date(now - 91 * 86400000).toISOString()), message('新', new Date(now - 89 * 86400000).toISOString())]);
  const original = archive.append;
  archive.append = () => { throw new Error('模拟归档不可写'); };
  try { assert.throws(() => chat.archiveExpired('边界'), /不可写/); }
  finally { archive.append = original; }
  assert.equal(chat.messages('边界').messages.length, 2);
  chat.archiveExpired('边界');
  chat.archiveExpired('边界');
  assert.equal(chat.messages('边界', '', 100, true).messages[0].content, '新');
  assert.equal(archive.all('边界').length, 1);
});

test('重建或清空发生在模型执行期间时，旧任务结果不会覆盖新任务', async () => {
  chat.ingestMessages('并发重建', [message('一条')]);
  const id = memory.requestJob('并发重建').jobId;
  await memory.processOnce({ config, jobId: id, complete: async () => {
    memory.requestJob('并发重建');
    return complete();
  } });
  assert.deepEqual(chat.getMember('并发重建').chatSummary, {});
  assert.equal(memory.getStatus('并发重建').jobs[0].status, 'pending');
  await drain(id);
  assert.equal(chat.getMember('并发重建').chatSummary.messageCount, 1);
  memory.requestJob('并发重建');
  await memory.processOnce({ config, jobId: id, complete: async () => {
    chat.clearMemberMessages('并发重建');
    return complete();
  } });
  assert.deepEqual(memory.getStatus('并发重建'), { chatSummary: {}, profile: {}, profileMeta: {}, jobs: [] });
});

test('总结使用宏观话题时间线提示词，保留带日期的条目并在增量处理时合并旧总结', async () => {
  chat.ingestMessages('话题时间线', [message('最近换了工作，正在适应新环境', '2026-09-20T10:00:00.000Z')]);
  const id = memory.requestJob('话题时间线').jobId;
  const topic = '2026-09-20｜工作近况：双方围绕工作变化与新环境适应交流。';
  await drain(id, async (messages) => {
    const prompt = messages[0].content;
    assert.match(prompt, /什么时间，双方聊过什么话题/);
    assert.match(prompt, /不要逐条复述消息/);
    assert.match(prompt, /不要把聊天里提到的未来活动日期当成聊天发生日期/);
    assert.match(prompt, /时间未明确/);
    assert.match(prompt, /最多保留20项/);
    assert.match(prompt, /2026-09-20T10:00:00.000Z/);
    return { ok: true, text: JSON.stringify({ summary: '双方主要交流工作与生活近况。', topics: [topic] }) };
  });
  assert.deepEqual(chat.getMember('话题时间线').chatSummary.topics, [topic]);
  chat.ingestMessages('话题时间线', [message('最近周末开始去爬山了', '2026-09-23T10:00:00.000Z')]);
  await drain(id, async (messages) => {
    assert.ok(messages[0].content.includes(topic));
    assert.match(messages[0].content, /不要只总结最后一批/);
    return { ok: true, text: JSON.stringify({ summary: '双方主要交流工作近况与休闲生活。', topics: [topic, '2026-09-23｜休闲生活：双方围绕周末活动与户外兴趣交流。'] }) };
  });
  assert.equal(chat.getMember('话题时间线').chatSummary.topics.length, 2);
});
