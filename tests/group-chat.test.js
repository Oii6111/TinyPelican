// 群聊：独立实体（kind='group'）、发言人作为联系人挂靠、显示名规则、同群多批归并。
// 关注点：群消息不混进任何联系人的私聊档案；同一批人复制两次不会裂成两个群。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaotihu-group-'));
process.env.XIAOTIHU_DATA_DIR = tmp;

const chatDb = require('../core/memory/chat-db');
const { resolveBatchTarget, groupDisplayName } = require('../core/lib/chat-parser');
const { ingestMessages } = require('../core/ingest/pipeline');

const SELF = ['六壹'];
const msg = (name, ts, content) => ({ name, ts, type: 'text', content });

// ── 归属判定 ───────────────────────────────────────────────────────────
test('只有一个非自己发言人 -> 私聊，归属到对方', () => {
  const target = resolveBatchTarget([
    msg('林夏', '2026-11-12 20:14', '想去看展'),
    msg('六壹', '2026-11-12 20:15', '周六？')
  ], SELF);
  assert.strictEqual(target.kind, 'contact');
  assert.strictEqual(target.name, '林夏');
  assert.deepStrictEqual(target.members, []);
});

test('两个以上非自己发言人 -> 群聊，显示名取前三个', () => {
  const target = resolveBatchTarget([
    msg('张三', '2026-11-20 10:00', '周六爬山'),
    msg('李四', '2026-11-20 10:01', '算我一个'),
    msg('王五', '2026-11-20 10:02', '我也去'),
    msg('六壹', '2026-11-20 10:03', '几点集合')
  ], SELF);
  assert.strictEqual(target.kind, 'group');
  assert.strictEqual(target.displayName, '张三、李四、王五');
  assert.deepStrictEqual(target.members, ['张三', '李四', '王五']);
});

test('发言人超过三个时补「等 N 人」', () => {
  assert.strictEqual(groupDisplayName(['a', 'b', 'c']), 'a、b、c');
  assert.strictEqual(groupDisplayName(['a', 'b', 'c', 'd']), 'a、b、c 等 4 人');
  assert.strictEqual(groupDisplayName(['a', 'b', 'c', 'd', 'e', 'f']), 'a、b、c 等 6 人');
});

test('自己昵称没配时无法判定归属', () => {
  const target = resolveBatchTarget([msg('林夏', '2026-11-12 20:14', '嗯'), msg('六壹', '2026-11-12 20:15', '嗯')], []);
  assert.strictEqual(target.kind, 'group');
});

// ── 入库 ───────────────────────────────────────────────────────────────
test('群入库：群是 group，发言人是 contact，消息只挂在群下面', () => {
  const batch = [
    msg('张三', '2026-11-20 10:00', '周六爬山'),
    msg('李四', '2026-11-20 10:01', '算我一个'),
    msg('六壹', '2026-11-20 10:02', '我也去')
  ];
  const target = resolveBatchTarget(batch, SELF);
  const added = ingestMessages(batch, target);
  assert.strictEqual(added, 3);

  const group = chatDb.getMember(target.name);
  assert.ok(group, '群实体应该被创建');
  assert.strictEqual(group.kind, 'group');
  assert.strictEqual(group.messages, 3);

  // 群里出现过的人不会被自动加成联系人：只记成 kind='member'
  for (const name of ['张三', '李四']) {
    const speaker = chatDb.getMember(name);
    assert.strictEqual(speaker.kind, 'member', `${name} 不该被自动加为联系人`);
    assert.strictEqual(chatDb.listMembers().some(m => m.name === name && m.kind === 'contact'), false,
      `${name} 不该出现在联系人列表里`);
    // 群里的原话不能算进他和你的私聊档案
    assert.strictEqual(chatDb.contactContext(name, { limit: 5 }).recentMessages.length, 0);
  }

  // 群成员表把发言人和群挂起来
  const members = chatDb.listGroupMembers(target.name).map((item) => item.name).sort();
  assert.deepStrictEqual(members, ['张三', '李四'].sort());

  // 联系人反查群
  assert.deepStrictEqual(chatDb.listGroupsForMember('张三').map((item) => item.name), [target.name]);
});

test('同一个群换一批人复制回来：按成员重合归并，不会裂成两个群', () => {
  const batch = [
    msg('张三', '2026-11-21 09:00', '几点集合'),
    msg('李四', '2026-11-21 09:01', '九点'),
    msg('赵六', '2026-11-21 09:02', '收到'),
    msg('六壹', '2026-11-21 09:03', '我晚十分钟')
  ];
  const target = resolveBatchTarget(batch, SELF);
  assert.strictEqual(target.displayName, '张三、李四、赵六');
  ingestMessages(batch, target);

  const groups = chatDb.listMembers('').filter((member) => member.kind === 'group');
  assert.strictEqual(groups.length, 1, '同一批人应该归到已有的那个群');
  assert.strictEqual(groups[0].name, '张三、李四', '沿用先建立的群名');
  // 新出现的人也挂进来
  const names = chatDb.listGroupMembers(groups[0].name).map((item) => item.name).sort();
  assert.deepStrictEqual(names, ['张三', '李四', '赵六'].sort());
});

test('只有一个人的群聊不会被当成私聊（成员不足 2 时不新建群，交给调用方判断）', () => {
  const found = chatDb.findGroupByMembers(['张三']);
  assert.strictEqual(found, null);
});

// ── 第三方观察（画像融合的输入）────────────────────────────────────────
test('群聊观察只取他自己在群里说的话，并带上群名和上一条语境', () => {
  const observations = chatDb.groupObservationsForMember('张三', { perGroup: 5 });
  assert.strictEqual(observations.length, 1);
  assert.strictEqual(observations[0].group, '张三、李四');
  const said = observations[0].messages.map((item) => item.content);
  // 私聊里没有他的话，这里的都是群里的
  assert.ok(said.includes('周六爬山'), '应该取到他在群里说的话：' + JSON.stringify(said));
  // 李四/赵六说的不能混进「他说的话」
  assert.ok(!said.includes('算我一个'));
  assert.ok(!said.includes('收到'));
});

test('群本身没有第三方观察（群不是人）', () => {
  assert.deepStrictEqual(chatDb.groupObservationsForMember('张三、李四'), []);
});

test('画像提示词：有群聊资料时声明第三方语境，并要求用 groupIds 引用', () => {
  const { buildContactProfilePrompt } = require('../core/engine/prompts/contact-profile');
  const member = { name: '张三', remark: '', profile: {} };
  const withGroups = buildContactProfilePrompt(member, { messages: 10 }, [
    { id: 'G1', group: '张三、李四', ts: '2026-11-20 10:00', content: '周六爬山', repliedTo: null }
  ]);
  assert.match(withGroups, /群聊观察（第三方语境）/);
  assert.match(withGroups, /groupIds/);
  assert.match(withGroups, /绝不能/);

  const without = buildContactProfilePrompt(member, { messages: 10 }, []);
  assert.doesNotMatch(without, /群聊观察（第三方语境）/);
  assert.match(without, /groupIds/);  // 格式里始终留位，只是没有群聊资料
});

// ── 清理 ───────────────────────────────────────────────────────────────
test('purgeInbox 只删掉早期那个假联系人，不碰真实联系人和群', () => {
  chatDb.ingestMessages('inbox', [msg('某人', '2026-01-01 00:00', '旧数据')]);
  const before = chatDb.getMember('inbox');
  assert.ok(before, '先要有 inbox');

  const removed = chatDb.purgeInbox();
  assert.strictEqual(removed, 1);
  assert.strictEqual(chatDb.getMember('inbox'), null);
  assert.ok(chatDb.getMember('张三'), '真实联系人不能被误删');
});

// ── 备注与身份分开 ─────────────────────────────────────────────────────
test('真群名进备注：界面显示用 remark，身份仍是按发言人拼的名字', () => {
  const batch = [msg('甲', '2026-12-01 09:00', 'a'), msg('乙', '2026-12-01 09:01', 'b')];
  const target = resolveBatchTarget(batch, SELF, { session: { name: '读书会', kind: 'group', memberCount: 12 } });
  assert.strictEqual(target.remark, '读书会');
  ingestMessages(batch, target);

  const group = chatDb.listGroups().find(item => item.remark === '读书会');
  assert.ok(group, '群应该按 remark 能查到');
  assert.strictEqual(group.name, '甲、乙', '身份名仍按发言人拼');
  assert.notStrictEqual(group.name, group.remark);
  assert.strictEqual(group.remark, '读书会');
});

test('真群名相同、发言人全换了，仍然归到同一个群', () => {
  const before = chatDb.listGroups().filter(item => item.remark === '读书会').length;
  const batch = [msg('丙', '2026-12-02 09:00', 'c'), msg('丁', '2026-12-02 09:01', 'd')];
  const target = resolveBatchTarget(batch, SELF, { session: { name: '读书会', kind: 'group', memberCount: 12 } });
  ingestMessages(batch, target);
  const after = chatDb.listGroups().filter(item => item.remark === '读书会').length;
  assert.strictEqual(after, before, '真群名是更可靠的归并键，不该裂成两个群');
});

test('群名和某个联系人重名时，不会把联系人接管成群', () => {
  chatDb.ingestMessages('阿杰', [msg('阿杰', '2026-11-22 10:00', '私聊一句')]);
  assert.strictEqual(chatDb.getMember('阿杰').kind, 'contact');

  const batch = [msg('阿杰', '2026-11-22 11:00', '群里说一句'), msg('六壹', '2026-11-22 11:01', '嗯')];
  const target = resolveBatchTarget(batch, SELF, { session: { name: '阿杰的小群', kind: 'group', memberCount: 5 } });
  ingestMessages(batch, target);

  assert.strictEqual(chatDb.getMember('阿杰').kind, 'contact', '联系人不能被群接管');
  assert.strictEqual(chatDb.contactContext('阿杰', { limit: 5 }).recentMessages.length, 1, '私聊那条还在');
  const group = chatDb.listGroups().find(item => item.remark === '阿杰的小群');
  assert.ok(group, '群应该被建出来');
  assert.strictEqual(group.messages, 2);
});

// ── 备注链路（回归：曾经在 normalizeTarget 里丢掉 remark，备注永远写不进去）────
test('normalizeTarget 不能把 remark 丢掉', () => {
  const { normalizeTarget } = require('../core/ingest/pipeline');
  const target = normalizeTarget({ kind: 'contact', name: 'Baby', displayName: '小宝贝', remark: '小宝贝', members: [] });
  assert.strictEqual(target.remark, '小宝贝', 'remark 丢失会让截图读到的名字永远写不进备注');
  assert.strictEqual(target.name, 'Baby', '身份名不受影响');
  // 老调用方只给字符串时不该凭空造备注
  assert.strictEqual(normalizeTarget('Baby').remark, '');
});

test('带 remark 入库会写进备注；已经有的备注不被覆盖', () => {
  const first = [msg('小明', '2026-12-05 10:00', '你好')];
  ingestMessages(first, { kind: 'contact', name: '小明', displayName: '小明备注', remark: '小明备注', members: [] });
  assert.strictEqual(chatDb.getMember('小明').remark, '小明备注');

  // 再来一次，remark 换了一个：不该把用户可能在界面上手改过的备注覆盖掉
  const second = [msg('小明', '2026-12-05 10:01', '在吗')];
  ingestMessages(second, { kind: 'contact', name: '小明', displayName: '别的名字', remark: '别的名字', members: [] });
  assert.strictEqual(chatDb.getMember('小明').remark, '小明备注');
});

test('群也会把截图读到的真群名写进备注', () => {
  const batch = [msg('甲', '2026-12-06 09:00', 'x'), msg('乙', '2026-12-06 09:01', 'y')];
  ingestMessages(batch, { kind: 'group', name: '甲、乙', displayName: '读书会', remark: '读书会', members: ['甲', '乙'] });
  const group = chatDb.listGroups().find(item => item.remark === '读书会');
  assert.ok(group, '群的备注应该写上');
});

test('群里的陌生人不会被自动加成联系人；加了他才出现', () => {
  const batch = [msg('老王', '2026-12-08 09:00', 'x'), msg('小赵', '2026-12-08 09:01', 'y')];
  ingestMessages(batch, { kind: 'group', name: '老王、小赵', displayName: '项目群', remark: '项目群', members: ['老王', '小赵'] });

  // 不在联系人列表里
  const contacts = chatDb.listMembers().filter(item => item.kind === 'contact').map(item => item.name);
  assert.strictEqual(contacts.includes('老王'), false, '群里的陌生人不能自动进联系人');
  assert.strictEqual(chatDb.getMember('老王').kind, 'member');
  // 但群成员列表里看得到
  assert.deepStrictEqual(chatDb.listGroupMembers('老王、小赵').map(item => item.name).sort(), ['小赵', '老王'].sort());
  assert.deepStrictEqual(chatDb.listGroupMembers('老王、小赵').map(item => item.kind).sort(), ['member', 'member']);

  // 用户主动加
  const promoted = chatDb.promoteContact('老王');
  assert.strictEqual(promoted.kind, 'contact');
  assert.strictEqual(chatDb.listMembers().some(item => item.name === '老王' && item.kind === 'contact'), true);
  // 另一个没加的仍然是 member
  assert.strictEqual(chatDb.getMember('小赵').kind, 'member');
});

test('群里见过的人后来直接私聊了，会自动升级成联系人', () => {
  const batch = [msg('阿明', '2026-12-09 09:00', 'z'), msg('六壹', '2026-12-09 09:01', 'w')];
  ingestMessages(batch, { kind: 'group', name: '小群', displayName: '小群', remark: '小群', members: ['阿明'] });
  assert.strictEqual(chatDb.getMember('阿明').kind, 'member');

  // 后来一对一聊了一次
  ingestMessages([msg('阿明', '2026-12-10 10:00', '私聊一句')], { kind: 'contact', name: '阿明', displayName: '阿明', remark: '', members: [] });
  assert.strictEqual(chatDb.getMember('阿明').kind, 'contact', '有过私聊就该升级成联系人');
});

// ── 群不是「人」：没有关系档案，也不进 AI 情感大师的联系人备选 ─────────────────
// 建档有四条入口（关系页、导入自动建档、意图确认、每日行动），所以兜在存储层。

function romanceRouter() {
  const { createRouter } = require('../core/api/router');
  const router = createRouter();
  require('../core/api/routes/romance')(router, {
    readBody: async req => JSON.stringify(req.body || {}),
    json(res, status, body) { Object.assign(res, { status, body }); }
  });
  return async (method, url, body) => {
    const response = { setHeader() {} };
    const req = { method, url, body, headers: { host: '127.0.0.1:18791', origin: 'http://127.0.0.1:18791', 'content-type': 'application/json' } };
    assert.equal(await router.match(req, response), true, `${method} ${url} 应该有路由`);
    return response;
  };
}

test('群不能建关系档案：存储层直接挡住，一段都不落盘', () => {
  const store = require('../core/memory/stores/romance-relationships');
  const group = chatDb.listGroups().find(item => item.remark === '项目群');
  assert.ok(group, '前置：项目群应该存在');
  const before = store.list().relationships.length;

  assert.strictEqual(store.create({ contactName: group.name, goal: '和这个群处好关系' }), null);
  assert.strictEqual(store.ensureForContact(group.name), null);
  assert.strictEqual(store.list().relationships.length, before, '不该多出一段「和群的关系」');
  assert.strictEqual(store.list().relationships.some(item => item.contactName === group.name), false);

  // 群里的人是真人，照常可以有自己的档案
  const member = chatDb.listGroupMembers(group.name)[0];
  assert.ok(store.create({ contactName: member.name, goal: '先认识一下' }), `${member.name} 是真人，应该可以建档案`);
});

test('关系接口拒绝群：400 并给出可读的理由；群列表也不再带关系档案', async () => {
  const call = romanceRouter();
  const group = chatDb.listGroups().find(item => item.remark === '项目群');

  const created = await call('POST', '/api/romance/relationships', { contactName: group.name, goal: '处好关系' });
  assert.strictEqual(created.status, 400);
  assert.match(created.body.error, /群聊不能作为关系档案的对象/);

  // 已存在的群关系也不允许被改成别的群
  const state = require('../core/memory/stores/romance-relationships').list();
  const anyItem = state.relationships[0];
  const updated = await call('POST', '/api/romance/relationships/' + encodeURIComponent(anyItem.id), { contactName: group.name });
  assert.strictEqual(updated.status, 400);
  assert.match(updated.body.error, /群聊不能作为关系档案的对象/);

  const groups = await call('GET', '/api/romance/groups');
  assert.strictEqual(groups.status, 200);
  assert.strictEqual(Object.hasOwn(groups.body.groups[0], 'relationship'), false, '群不是关系对象，别再把档案发给前端');
});

test('历史遗留的群关系也进不了情感大师：教练接口 400，不会去调模型', async () => {
  const fs = require('node:fs');
  const { getPaths } = require('../core/lib/paths');
  const group = chatDb.listGroups().find(item => item.remark === '项目群');
  const file = getPaths().romanceRelationships;
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  // 老版本写下的脏数据：直接塞文件，绕过存储层的拦截
  state.relationships.push({
    id: 'legacy-group', contactName: group.name, label: '', type: '待了解', stage: '待分析',
    status: '待分析', goal: '旧数据', note: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
  });
  fs.writeFileSync(file, JSON.stringify(state, null, 2));

  const call = romanceRouter();
  for (const [method, url, body] of [
    ['GET', '/api/romance/coach/legacy-group', null],
    ['POST', '/api/romance/coach', { relationshipId: 'legacy-group', type: 'reply' }],
    ['POST', '/api/romance/coach/chat', { relationshipId: 'legacy-group', message: '怎么开口' }]
  ]) {
    const response = await call(method, url, body);
    assert.strictEqual(response.status, 400, `${method} ${url} 该被挡住`);
    assert.match(response.body.error, /群聊不能作为关系档案的对象/);
  }
});

