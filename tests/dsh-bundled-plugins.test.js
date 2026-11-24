'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  BUNDLED_PROFILE_PLUGINS,
  REGISTRY_PLUGINS,
  ensureBundledPlugins,
  registerInManifest,
  resolvable,
  copyTree
} = require('../core/agent/dsh-bundled-plugins');

const ROOT = path.resolve(__dirname, '..');

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tp-bundled-'));
}

function profileDirOf(home, profile = 'web') {
  return path.join(home, 'profiles', profile);
}

function writeProfile(home, { bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'], dependencies = {} } = {}) {
  const dir = profileDirOf(home);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies,
    dsh: { profile: { bundles } }
  }, null, 2) + '\n', 'utf8');
  return dir;
}

function installMarket(dir) {
  const market = path.join(dir, 'node_modules', 'dshmarket');
  fs.mkdirSync(market, { recursive: true });
  fs.writeFileSync(path.join(market, 'package.json'), JSON.stringify({ name: 'dshmarket', version: '1.84.1' }));
}

// 模拟 DSH 的 `dsh plugin add`：初始化 profile、把包装进 node_modules、登记 bundle。
function fakeAdd(options, { calls = [] } = {}) {
  calls.push(options);
  const dir = profileDirOf(options.home, options.profile);
  if (!fs.existsSync(path.join(dir, 'package.json'))) writeProfile(options.home);
  installMarket(dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  manifest.dependencies.dshmarket = '^1.84.1';
  manifest.dsh.profile.bundles.push('dshmarket');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { ok: true, status: 0, output: '' };
}

test('缺 dshmarket 时用 dsh plugin add 从 npm 安装，第二次启动不再安装', (context) => {
  const home = tempHome();
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = writeProfile(home);
  const calls = [];
  const addPackage = (options) => fakeAdd(options, { calls });
  const install = () => { throw new Error('本地插件已直接落盘，不应触发 pnpm install'); };

  const first = ensureBundledPlugins({ home, contentRoot: ROOT, dshBin: process.execPath, addPackage, install });
  assert.strictEqual(first.ok, true, first.errors.join('\n'));
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].spec, `dshmarket@${REGISTRY_PLUGINS.find((p) => p.name === 'dshmarket').spec}`);
  assert.ok(resolvable(dir, 'dshmarket'), '安装后 profile 里应能解析到 dshmarket');
  assert.ok(first.applied.some((line) => line.includes('dsh plugin add')));

  const second = ensureBundledPlugins({ home, contentRoot: ROOT, dshBin: process.execPath, addPackage, install });
  assert.strictEqual(second.ok, true, second.errors.join('\n'));
  assert.strictEqual(calls.length, 1, '已经能解析时不应再次安装');
  assert.ok(second.skipped.some((line) => line.includes('dshmarket')));
});

test('profile 不存在时由 dsh plugin add 先初始化，再登记随包本地插件', (context) => {
  const home = tempHome();
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const installCalls = [];
  const result = ensureBundledPlugins({
    home,
    contentRoot: ROOT,
    dshBin: process.execPath,
    addPackage: (options) => fakeAdd(options, { calls }),
    install: (options) => { installCalls.push(options); return { ok: true, status: 0, output: '' }; }
  });
  assert.strictEqual(result.ok, true, result.errors.join('\n'));
  const dir = profileDirOf(home);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  assert.strictEqual(manifest.dependencies.dshmarket, '^1.84.1');
  assert.ok(manifest.dependencies['tinypelican-dsh-market'].startsWith('file:./plugins/'));
  assert.ok(manifest.dsh.profile.bundles.includes('tinypelican-dsh-market'));
  assert.ok(fs.existsSync(path.join(dir, 'plugins', 'tinypelican-dsh-market', 'cordis.patch.yml')));
  assert.ok(fs.existsSync(path.join(dir, 'node_modules', 'tinypelican-dsh-market', 'lib', 'index.js')));
});

test('安装失败只记错误、不抛异常，也不影响本地插件之外的流程', (context) => {
  const home = tempHome();
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = ensureBundledPlugins({
    home,
    contentRoot: ROOT,
    dshBin: process.execPath,
    addPackage: () => ({ ok: false, status: 1, output: 'ERR_PNPM_FETCH_404  dshmarket' }),
    install: () => ({ ok: true, status: 0, output: '' })
  });
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.some((line) => line.includes('dsh plugin add 失败')));
  assert.ok(result.skipped.some((line) => line.includes('profile')), 'profile 没生成时应说明下次再登记');
});

test('用户自己改过本地插件依赖时，走 dsh plugin install 建链接', (context) => {
  const home = tempHome();
  context.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = writeProfile(home, {
    dependencies: { dshmarket: '^1.84.1', 'tinypelican-dsh-market': '^0.9.0' }
  });
  installMarket(dir);
  const installCalls = [];
  const result = ensureBundledPlugins({
    home,
    contentRoot: ROOT,
    dshBin: process.execPath,
    addPackage: () => { throw new Error('已经能解析到 dshmarket，不应再装'); },
    install: (options) => { installCalls.push(options); return { ok: true, status: 0, output: '' }; }
  });
  assert.strictEqual(result.ok, true, result.errors.join('\n'));
  assert.strictEqual(installCalls.length, 1);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  assert.strictEqual(manifest.dependencies['tinypelican-dsh-market'], '^0.9.0', '用户已换的来源不能被覆盖');
});

test('registerInManifest 增补依赖与 bundle，第二次是空操作', () => {
  const home = tempHome();
  try {
    const dir = writeProfile(home);
    const plugin = { name: 'tinypelican-dsh-market', spec: 'file:./plugins/tinypelican-dsh-market' };
    const first = registerInManifest(dir, plugin);
    assert.deepStrictEqual(first, { changed: true, addedDependency: true, addedBundle: true });
    const second = registerInManifest(dir, plugin);
    assert.deepStrictEqual(second, { changed: false, addedDependency: false, addedBundle: false });
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.strictEqual(manifest.dependencies[plugin.name], plugin.spec);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('随包插件源码齐全（package.json / 补丁 / host 半 / client 半）', () => {
  assert.ok(BUNDLED_PROFILE_PLUGINS.length >= 1);
  for (const plugin of BUNDLED_PROFILE_PLUGINS) {
    const dir = path.join(ROOT, plugin.sourceDir);
    for (const rel of ['package.json', 'cordis.patch.yml', path.join('lib', 'index.js'), path.join('client', 'client.js')]) {
      assert.ok(fs.existsSync(path.join(dir, rel)), `${plugin.name} 缺少 ${rel}`);
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.strictEqual(pkg.name, plugin.name);
    assert.ok(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch, '必须是 DSH bundle');
    assert.strictEqual(pkg.dsh.client.platform, 'web');
    assert.ok(pkg.exports['./client'], 'client 半必须从 ./client 导出');
  }
});

test('plugin-market dialog is mounted outside the add-plugin menu lifecycle', () => {
  const source = fs.readFileSync(path.join(
    ROOT, 'agent', 'dsh-plugins', 'tinypelican-market', 'client', 'client.js'
  ), 'utf8');
  const overlayStart = source.indexOf('function MarketOverlayHost');
  const menuStart = source.indexOf('function InstallFromMarketItem');
  const exportsStart = source.indexOf('exports.name =');
  assert.ok(overlayStart > 0 && menuStart > overlayStart && exportsStart > menuStart);
  assert.match(source, /name: 'shell\.overlay'/);
  assert.match(source.slice(overlayStart, menuStart), /h\(MarketDialog/);
  assert.doesNotMatch(source.slice(menuStart, exportsStart), /MarketDialog/);
});

test('copyTree 跳过开发期目录，只写真变了的文件', () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-src-'));
  fs.mkdirSync(path.join(src, 'src'), { recursive: true });
  fs.mkdirSync(path.join(src, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(src, 'lib', 'index.js'), 'ok', 'utf8');
  fs.writeFileSync(path.join(src, 'src', 'ignored.ts'), 'nope', 'utf8');
  const dst = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-dst-')), 'out');

  const first = copyTree(src, dst);
  assert.deepStrictEqual(first, { files: 1, changed: true });
  assert.ok(fs.existsSync(path.join(dst, 'lib', 'index.js')));
  assert.ok(!fs.existsSync(path.join(dst, 'src')));

  const second = copyTree(src, dst);
  assert.deepStrictEqual(second, { files: 1, changed: false }, '内容没变就不该再写');

  fs.writeFileSync(path.join(src, 'lib', 'index.js'), 'changed', 'utf8');
  const third = copyTree(src, dst);
  assert.deepStrictEqual(third, { files: 1, changed: true });
  assert.strictEqual(fs.readFileSync(path.join(dst, 'lib', 'index.js'), 'utf8'), 'changed');
});
