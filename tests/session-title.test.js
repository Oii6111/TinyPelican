// 会话名读取（截窗口标题条 + 视觉模型）与它在归属判定里的作用。
// 关注点：只在微信窗口 + 开关没被显式关掉时才动（默认开启）；任何失败都退回按发言人推断，绝不挡住入库。
//
// 这个测试文件不直接依赖 core/lib/chat-parser 的 resolveBatchTarget：
// 归属判定在 clipboard.js 里有一个「优先上游、缺失本地兜底」的接缝，
// 这里统一通过 ClipboardWatcher 的交付链路验证行为，T3 合入前后都能跑。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaotihu-title-'));
process.env.XIAOTIHU_DATA_DIR = tmp;

const { parseTitleJson, normalizeTitle, captureStrip, readTitleFromBytes, classifyCaptureExit, describeCaptureFailure } = require('../core/capture/session-title');
const { ClipboardWatcher } = require('../core/capture/clipboard');

const SELF = ['六壹'];
const msg = (name, ts, content) => ({ name, ts, type: 'text', content });
const WIN = {
  handle: '123',
  pid: '9',
  processName: 'WeChat',
  bounds: { left: 0, top: 0, right: 800, bottom: 600 },
  dpi: 96
};
// 块格式：昵称 / 时间 / 内容，消息之间空行分隔
const chatOf = (...pairs) => pairs
  .map(([name, ts, content]) => [name, ts, content].join('\n'))
  .join('\n\n');
const TS_ZHANG = '2026年11月20日 10:00';
const TS_LIN = '2026年11月12日 20:14';

// ── 视觉模型输出解析 ───────────────────────────────────────────────────
test('会话名 JSON：正常、带代码块、乱码三种输入', () => {
  assert.deepStrictEqual(parseTitleJson('{"name":"周末爬山群","kind":"group","memberCount":23}'),
    { name: '周末爬山群', kind: 'group', memberCount: 23 });
  assert.deepStrictEqual(parseTitleJson('```json\n{"name":"林夏","kind":"contact","memberCount":0}\n```'),
    { name: '林夏', kind: 'contact', memberCount: 0 });
  assert.strictEqual(parseTitleJson('我看不出来'), null);
  assert.strictEqual(parseTitleJson('{"name":"","kind":"unknown","memberCount":0}'), null, '空名字要当成没读到');
});

test('name 长度截断、memberCount 容错', () => {
  const long = normalizeTitle({ name: 'x'.repeat(200), kind: 'group', memberCount: 'abc' });
  assert.strictEqual(long.name.length, 80);
  assert.strictEqual(long.memberCount, 0);
  assert.strictEqual(normalizeTitle({ name: '林夏', kind: '奇怪的类型' }).kind, 'contact');
});

test('没配置视觉模型 / 空截图 / 无窗口句柄时都不发请求，直接返回 null', async () => {
  // 空截图：连 visionTarget 都不进
  assert.strictEqual(await readTitleFromBytes(null, {}), null);
  assert.strictEqual(await readTitleFromBytes(Buffer.alloc(0), {}), null);
  // 配置里没有视觉模型：visionTarget 不 ok，返回 null（不会走到 chatCompletion）
  assert.strictEqual(await readTitleFromBytes(Buffer.from('fake-png'), {}), null);
  // 无效句柄：不起 PowerShell 截屏
  assert.strictEqual(await captureStrip(0), null);
  assert.strictEqual(await captureStrip('not-a-number'), null);
});

// ── 截图失败的归类与日志 ────────────────────────────────────────────────
// 之前的实现用 error.stdout 拼详情，而 execFile 的 stdout 在回调第二个参数上，
// 结果日志里只剩 "Command failed ... | 5"，真正原因（ERR printwindow / blank）全丢了。
test('截图退出码分类：ok / not-visible / printwindow / blank', () => {
  assert.strictEqual(classifyCaptureExit(0, 'OK 800x150 printwindow\r\n'), 'ok');
  assert.strictEqual(classifyCaptureExit(7, 'ERR not-visible\r\n'), 'not-visible');
  assert.strictEqual(classifyCaptureExit(5, 'ERR printwindow\r\n'), 'printwindow');
  assert.strictEqual(classifyCaptureExit(6, 'ERR blank dev=0.00 screen\r\n'), 'blank');
  assert.strictEqual(classifyCaptureExit(3, 'ERR no-window\r\n'), 'no-window');
  assert.strictEqual(classifyCaptureExit(4, 'ERR empty-rect\r\n'), 'empty-rect');
  assert.strictEqual(classifyCaptureExit('ENOENT', ''), 'failed');
});

test('截图失败详情：stdout 里的真实原因必须保留下来', () => {
  const error = Object.assign(new Error('Command failed: powershell.exe ...'), { code: 5 });
  const detail = describeCaptureFailure({ error, stdout: 'ERR printwindow\r\n', stderr: '' });
  assert.ok(detail.includes('5'), '退出码要在详情里');
  assert.ok(detail.includes('ERR printwindow'), 'ERR 原因要在详情里，不能再只剩 Command failed');
  assert.ok(detail.indexOf('ERR printwindow') < 120, '原因要排在前面：日志截断时不能先把原因切掉');

  // stderr 也不能丢（Add-Type 失败时原因只在 stderr）
  const stderrDetail = describeCaptureFailure({
    error: Object.assign(new Error('Command failed'), { code: 1 }),
    stdout: '',
    stderr: 'Add-Type : access denied'
  });
  assert.ok(stderrDetail.includes('Add-Type : access denied'));
});

test('captureStrip：窗口不可见（退出码 7）是正常情况，返回 null 且不读文件', async () => {
  let calls = 0;
  let argsSeen = null;
  const exec = (cmd, args, opts, cb) => {
    calls += 1;
    argsSeen = args;
    cb(Object.assign(new Error('Command failed'), { code: 7 }), 'ERR not-visible\r\n', '');
  };
  assert.strictEqual(await captureStrip(123, { execFileImpl: exec }), null);
  assert.strictEqual(calls, 1);
  assert.ok(argsSeen.includes('-Handle') && argsSeen.includes('123'));
});

test('captureStrip：成功时把截图 PNG 读回来（注入 execFile，不真的起 PowerShell）', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  const exec = (cmd, args, opts, cb) => {
    const out = args[args.indexOf('-Out') + 1];
    fs.writeFileSync(out, png);
    cb(null, 'OK 800x150 printwindow\r\n', '');
  };
  const bytes = await captureStrip(123, { execFileImpl: exec });
  assert.ok(bytes, '成功时应返回截图字节');
  assert.strictEqual(bytes.length, png.length);
});

test('取不到进程名时，仅用可见微信窗口兜底，否则输出协议占位符', { skip: process.platform !== 'win32' }, () => {
  // 执行传感器的同一段 PowerShell，替换 Win32 查询，不接触真实窗口/剪贴板。
  const sensor = fs.readFileSync(path.join(__dirname, '../core/capture/clipboard-sensor.ps1'), 'utf8');
  const start = sensor.indexOf('        $procId = 0');
  const end = sensor.indexOf('        $left = 0;', start);
  assert.ok(start >= 0 && end > start);
  const probe = `
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Add-Type 'public static class XTHClipboard { public static bool Visible=true; public static System.IntPtr GetForegroundWindow(){return (System.IntPtr)123;} public static int GetForegroundPid(){return 2147483600;} public static bool IsWindow(System.IntPtr h){return true;} public static bool IsWindowVisible(System.IntPtr h){return Visible;} public static bool IsIconic(System.IntPtr h){return false;} public static string ClassNameOf(System.IntPtr h){return "Qt515QWindowIcon";} public static string TitleOf(System.IntPtr h){return "Weixin";} }'
function Get-Process { throw 'unavailable' }
function Get-CimInstance { throw 'unavailable' }
$nativeAvailable=$true
foreach ($visible in @($true,$false)) {
  [XTHClipboard]::Visible=$visible
${sensor.slice(start, end)}
  Write-Output $pname
}`;
  const output = require('node:child_process').execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(probe, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true });
  assert.deepEqual(output.trim().split(/\r?\n/), ['Weixin', '-']);
});

// ── Watcher 的调用条件 ──────────────────────────────────────────────────
// 截图一律用假的：测试里不该真的去截屏或调模型
const fakeStrip = async () => Buffer.from('fake-png-bytes');
function makeWatcher(config, reader) {
  return new ClipboardWatcher({ onBatch: () => {}, config, sessionReader: reader, stripCapture: fakeStrip });
}

test('「微信窗口 + 开关没关 + 有句柄」才去读会话名；缺省配置默认开启', async () => {
  let calls = 0;
  const reader = async () => { calls++; return { name: '林夏', kind: 'contact', memberCount: 0 }; };
  const on = makeWatcher({ pollMs: 1, selfNicknames: SELF, capture: { readSessionTitle: true } }, reader);

  assert.deepStrictEqual(await on._readSession({ handle: '123', processName: 'Weixin' }),
    { name: '林夏', kind: 'contact', memberCount: 0 });
  assert.strictEqual(calls, 1);

  // 非微信窗口：不该截图
  assert.strictEqual(await on._readSession({ handle: '123', processName: 'chrome' }), null);
  // 没有句柄
  assert.strictEqual(await on._readSession({ processName: 'Weixin' }), null);
  // 默认开启：老配置里没有这个键，也要读会话名（只有它能纠正「群里只有一个人说话」）
  const byDefault = makeWatcher({ pollMs: 1, selfNicknames: SELF, capture: {} }, reader);
  assert.deepStrictEqual(await byDefault._readSession({ handle: '123', processName: 'Weixin' }),
    { name: '林夏', kind: 'contact', memberCount: 0 });
  assert.strictEqual(calls, 2, '默认开启：缺省配置应调用视觉模型');

  // 显式 false 才关掉：不截屏、不调模型
  const off = makeWatcher({ pollMs: 1, selfNicknames: SELF, capture: { readSessionTitle: false } }, reader);
  assert.strictEqual(await off._readSession({ handle: '123', processName: 'Weixin' }), null);
  assert.strictEqual(calls, 2, '关掉后不该再调用视觉模型');

  // 显式注入 false：彻底关掉
  const disabled = new ClipboardWatcher({ onBatch: () => {}, config: { pollMs: 1, selfNicknames: SELF, capture: { readSessionTitle: true } }, sessionReader: false, stripCapture: fakeStrip });
  assert.strictEqual(await disabled._readSession({ handle: '123', processName: 'Weixin' }), null);
});

test('读取失败不影响入库：异常被吞掉，返回 null', async () => {
  const broken = makeWatcher({ pollMs: 1, selfNicknames: SELF, capture: { readSessionTitle: true } },
    async () => { throw new Error('模型挂了'); });
  assert.strictEqual(await broken._readSession({ handle: '123', processName: 'Weixin' }), null);
});

test('读不到会话名时重截一次：复制那一刻可能刚好被盖住', async () => {
  let captures = 0;
  let reads = 0;
  const watcher = new ClipboardWatcher({
    onBatch: () => {},
    config: { pollMs: 1, selfNicknames: SELF, capture: { readSessionTitle: true } },
    stripCapture: async () => { captures += 1; return Buffer.from('strip'); },
    // 第一次没读到，第二次读到
    sessionReader: async () => { reads += 1; return reads === 1 ? null : { name: '林夏', kind: 'contact', memberCount: 0 }; }
  });
  watcher.running = true;
  const session = await watcher._readSession({ handle: '123', processName: 'Weixin' });
  assert.deepStrictEqual(session, { name: '林夏', kind: 'contact', memberCount: 0 });
  assert.equal(captures, 2, '第一次没读到应该重新截一次');
  assert.equal(reads, 2);
});

test('两次都读不到就老老实实返回 null，不重试第三次', async () => {
  let captures = 0;
  const watcher = new ClipboardWatcher({
    onBatch: () => {},
    config: { pollMs: 1, selfNicknames: SELF, capture: { readSessionTitle: true } },
    stripCapture: async () => { captures += 1; return Buffer.from('strip'); },
    sessionReader: async () => null
  });
  watcher.running = true;
  assert.strictEqual(await watcher._readSession({ handle: '123', processName: 'Weixin' }), null);
  assert.equal(captures, 2);
});

// ── 归属判定：会话名优先（走完整交付链路）───────────────────────────────
// 通过 _handleClip → 防抖队列 → _flushBatches 交付，断言 onBatch 收到的 target。
// 这样既验证接线，又不依赖 chat-parser 是否已经导出 resolveBatchTarget。
function makeDeliveryWatcher(session) {
  const batches = [];
  const watcher = new ClipboardWatcher({
    onBatch: (batch) => batches.push(batch),
    config: { pollMs: 1, selfNicknames: SELF, capture: { enabled: true, readSessionTitle: true } },
    stripCapture: fakeStrip,
    sessionReader: async () => session
  });
  watcher.running = true;
  return { watcher, batches };
}

test('窗口说是群聊：一段只有一个发言人的群聊也不会被误判成私聊', async () => {
  const { watcher, batches } = makeDeliveryWatcher({ name: '周末爬山群', kind: 'group', memberCount: 23 });
  watcher._handleClip(chatOf(['张三', TS_ZHANG, '周六爬山'], ['六壹', '2026年11月20日 10:02', '我也去']), WIN);
  await watcher._flushBatches();

  assert.strictEqual(batches.length, 1);
  const target = batches[0].target;
  assert.strictEqual(target.kind, 'group', '窗口说是群，就不能按单发言人判成私聊');
  // 截图读到的真群名进 remark；name 仍按发言人拼（身份用）
  assert.strictEqual(target.remark, '周末爬山群');
  assert.strictEqual(target.name, '张三');
  assert.strictEqual(target.memberCount, 23);
  assert.strictEqual(target.source, 'window');
  assert.deepStrictEqual(target.members, ['张三'], '成员只记本批真的说过话的人');
  assert.strictEqual(batches[0].contact, '', '群聊不落成某个联系人的私聊');
});

test('窗口说是私聊：名字仍然用剪贴板里原文的那个人', async () => {
  const { watcher, batches } = makeDeliveryWatcher({ name: '林夏（备注）', kind: 'contact', memberCount: 0 });
  watcher._handleClip(chatOf(['林夏', TS_LIN, '想去看展'], ['六壹', '2026年11月12日 20:15', '周六？']), WIN);
  await watcher._flushBatches();

  assert.strictEqual(batches.length, 1);
  const target = batches[0].target;
  assert.strictEqual(target.kind, 'contact');
  assert.strictEqual(target.name, '林夏', '标题可能被截断或套了备注名，以消息原文为准');
  assert.strictEqual(target.remark, '林夏（备注）', '截图读到的显示名进备注');
  assert.strictEqual(target.source, 'window');
  assert.strictEqual(batches[0].contact, '林夏');
});

test('重复复制首次读到标题时只补已有私聊的空备注，不重复归档', async () => {
  const { ingestMessages } = require('../core/ingest/pipeline');
  const chatDb = require('../core/memory/chat-db');
  const name = '重复复制昵称';
  let session = null;
  const deliveries = [];
  const watcher = new ClipboardWatcher({
    config: { selfNicknames: SELF, capture: { readSessionTitle: true } },
    stripCapture: fakeStrip, sessionReader: async () => session,
    onBatch: ({ msgs, target, repeat }) => deliveries.push([repeat, ingestMessages(msgs, target, { repeat })])
  });
  watcher.running = true;
  const copy = async () => {
    watcher._handleClip(chatOf([name, TS_LIN, '重复复制测试']), WIN);
    await watcher._flushBatches();
  };
  await copy();
  assert.equal(chatDb.getMember(name).remark, '');
  session = { name: '微信备注', kind: 'contact' };
  await copy();
  assert.equal(chatDb.getMember(name).remark, '微信备注');
  chatDb.updateMember(name, { remark: '手填备注' });
  await copy();
  assert.equal(chatDb.getMember(name).remark, '手填备注');
  assert.equal(chatDb.getMember(name).messages, 1);
  assert.deepEqual(deliveries, [[false, 1], [true, 0], [true, 0]]);
  ingestMessages([], { kind: 'contact', name: '不存在的昵称', remark: '不应创建', source: 'window' }, { repeat: true });
  assert.equal(chatDb.getMember('不存在的昵称'), null);
});

test('窗口没读出来时保持原来的启发式', async () => {
  const single = makeDeliveryWatcher(null);
  single.watcher._handleClip(chatOf(['张三', TS_ZHANG, '周六爬山']), WIN);
  await single.watcher._flushBatches();
  assert.strictEqual(single.batches.length, 1);
  assert.strictEqual(single.batches[0].target.kind, 'contact');
  assert.strictEqual(single.batches[0].target.source, 'speakers');
  assert.strictEqual(single.batches[0].contact, '张三');

  const group = makeDeliveryWatcher(null);
  group.watcher._handleClip(chatOf(
    ['张三', TS_ZHANG, '周六爬山'],
    ['李四', '2026年11月20日 10:01', '算我']
  ), WIN);
  await group.watcher._flushBatches();
  assert.strictEqual(group.batches.length, 1);
  assert.strictEqual(group.batches[0].target.kind, 'group');
  assert.strictEqual(group.batches[0].target.source, 'speakers');
  assert.strictEqual(group.batches[0].contact, '');
});
