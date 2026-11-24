// 小鹈鹕 — 随安装包分发的 DSH 插件
//
// 这里有两种「随包」：
//
//   1. 注册表插件（dshmarket）：安装包里**不再带离线副本**。首次启动时调用 DSH
//      自己的 `dsh plugin --profile web add dshmarket@<range>`：DSH 会初始化
//      profile、用 pnpm 从 npm 安装，并把带 dsh.bundle 的包自动登记成 profile
//      的一层。版本选择、依赖解析、DSH 兼容性检查都交给 DSH 自己，用户也能在
//      「插件」页里正常升级 / 停用。pnpm 随安装包内置（packaging/vendor 里的
//      pnpm），由 core/agent/dsh-client.js 在拉起 DSH 前放进 PATH。
//
//   2. 本地插件（tinypelican-market）：源码随包发出去，复制进 profile/plugins/
//      并以 file: 依赖登记，再用 DSH 自己的 plugin 命令跑一次 pnpm install 建链接。
//
// 设计约束：
//   - 只在需要时动手：profile 里已经能解析到就什么都不做，用户在「插件」页里
//     升级 / 换源过的依赖保持原样；
//   - 失败绝不影响启动：装不上就记一条日志，界面少一个入口，其它照常；
//   - 不联网也能启动：只是市场入口不出现，核心与其它页面不受影响。
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/** 需要从 npm 安装的注册表插件。只在 profile 里解析不到时安装。 */
const REGISTRY_PLUGINS = [
  { name: 'dshmarket', spec: '^1.84.1', timeoutMs: 300000 }
];

/** 随包本地插件清单。sourceDir 相对 content 根目录（dev 下就是仓库根）。 */
const BUNDLED_PROFILE_PLUGINS = [
  {
    name: 'tinypelican-dsh-market',
    sourceDir: path.join('agent', 'dsh-plugins', 'tinypelican-market')
  }
];

/** profile 里存放本地插件的目录（相对 profile 目录）。 */
const PROFILE_PLUGINS_DIR = 'plugins';

/** 复制时跳过的开发期产物。 */
const SKIP_COPY = new Set(['.git', 'node_modules', 'src', 'test', 'tests', '*.tsbuildinfo']);

function profileDirFor(home, profile) {
  return path.join(home, 'profiles', profile);
}

function hasProfile(profileDir) {
  try {
    return fs.existsSync(path.join(profileDir, 'package.json'));
  } catch {
    return false;
  }
}

/**
 * 递归复制目录，只写真正变了的文件（产品升级时 profile 里那份要跟着更新）。
 * 逐项判断，不做 shell 调用（Windows 路径更省心）。
 * @param {string} from 源目录
 * @param {string} to 目标目录
 * @returns {{ files: number, changed: boolean }} 处理的文件数与是否有内容变化
 */
function copyTree(from, to) {
  let files = 0;
  let changed = false;
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP_COPY.has(entry.name)) continue;
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      const nested = copyTree(src, dst);
      files += nested.files;
      changed = changed || nested.changed;
    } else if (entry.isFile()) {
      const next = fs.readFileSync(src);
      let same = false;
      try {
        same = fs.readFileSync(dst).equals(next);
      } catch {
        same = false;
      }
      if (!same) {
        fs.writeFileSync(dst, next);
        changed = true;
      }
      files += 1;
    }
  }
  return { files, changed };
}

/**
 * 在 profile 的 package.json 里登记一个本地插件。
 *
 * 只做增补：已有的 dependencies 条目（包括用户自己换过来源的）保持原样，
 * 只有缺的时候才补上。返回是否真的改动了文件。
 * @param {string} profileDir profile 目录
 * @param {{ name: string, spec: string }} plugin 包名与依赖说明（file: 相对路径）
 * @returns {{ changed: boolean, addedDependency: boolean, addedBundle: boolean }}
 */
function registerInManifest(profileDir, plugin) {
  const file = path.join(profileDir, 'package.json');
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { changed: false, addedDependency: false, addedBundle: false, error: 'profile package.json 读不到' };
  }
  if (manifest === null || typeof manifest !== 'object') {
    return { changed: false, addedDependency: false, addedBundle: false, error: 'profile package.json 不是对象' };
  }
  let addedDependency = false;
  let addedBundle = false;

  if (manifest.dependencies === undefined || manifest.dependencies === null || typeof manifest.dependencies !== 'object') {
    manifest.dependencies = {};
  }
  if (typeof manifest.dependencies[plugin.name] !== 'string') {
    manifest.dependencies[plugin.name] = plugin.spec;
    addedDependency = true;
  }

  if (manifest.dsh === undefined || manifest.dsh === null || typeof manifest.dsh !== 'object') manifest.dsh = {};
  if (manifest.dsh.profile === undefined || manifest.dsh.profile === null || typeof manifest.dsh.profile !== 'object') manifest.dsh.profile = {};
  if (!Array.isArray(manifest.dsh.profile.bundles)) manifest.dsh.profile.bundles = [];
  if (!manifest.dsh.profile.bundles.includes(plugin.name)) {
    manifest.dsh.profile.bundles.push(plugin.name);
    addedBundle = true;
  }

  const changed = addedDependency || addedBundle;
  if (changed) fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { changed, addedDependency, addedBundle };
}

/**
 * profile 的 node_modules 里是否真的能解析到这个插件。
 * @param {string} profileDir profile 目录
 * @param {string} name 包名
 * @returns {boolean}
 */
function resolvable(profileDir, name) {
  try {
    return fs.existsSync(path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json'));
  } catch {
    return false;
  }
}

function tailLines(text, count = 6) {
  return String(text || '').split(/\r?\n/).filter(Boolean).slice(-count).join(' / ');
}

/**
 * 调用 DSH 自己的插件命令（内部转发给 pnpm）。
 * @param {object} options
 * @param {string} options.dshBin dsh CLI 入口（lib/bin.js）
 * @param {string} options.profile profile 名
 * @param {string} options.home DSH_HOME
 * @param {NodeJS.ProcessEnv} options.env 子进程环境（PATH 里要有 pnpm）
 * @param {string[]} options.args 转发给 pnpm 的参数，如 ['add', 'dshmarket@^1.84.1']
 * @param {number} [options.timeoutMs] 超时
 * @returns {{ ok: boolean, status: number|null, output: string }}
 */
function runDshPlugin({ dshBin, profile, home, env, args, timeoutMs = 180000 }) {
  const result = spawnSync(process.execPath, [dshBin, 'plugin', '--profile', profile, ...args], {
    cwd: path.dirname(dshBin),
    env: { ...env, DSH_HOME: home, CI: 'true' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  const status = typeof result.status === 'number' ? result.status : null;
  return { ok: !result.error && status === 0, status, output };
}

/** 用 dsh 自己的 plugin add 从 npm 安装一个注册表插件（会初始化 profile 并登记 bundle）。 */
function addRegistryPackage({ dshBin, profile, home, env, spec, timeoutMs }) {
  return runDshPlugin({ dshBin, profile, home, env, args: ['add', spec], timeoutMs });
}

/** 用 dsh 自己的插件命令在 profile 里跑一次 pnpm install。 */
function installProfile({ dshBin, profile, home, env }) {
  return runDshPlugin({ dshBin, profile, home, env, args: ['install'] });
}

/**
 * 确保随包插件在给定 profile 里就位。
 *
 * 谁调用：DSH web 拉起之前（core/agent/dsh-web-client.js 的 spawnDshWeb）。
 * 什么时候什么都不做：插件已在 profile 里解析得到。
 * @param {object} options
 * @param {string} options.home DSH_HOME
 * @param {string} options.contentRoot content 根目录（打包版是 resources/content）
 * @param {string} options.dshBin dsh CLI 入口
 * @param {string} [options.profile] profile 名，默认 web
 * @param {NodeJS.ProcessEnv} [options.env] 子进程环境
 * @param {(level: string, message: string) => void} [options.log] 日志回调
 * @param {Function} [options.addPackage] 注入点（测试用）：从 npm 安装注册表插件
 * @param {Function} [options.install] 注入点（测试用）：在 profile 里跑 pnpm install
 * @returns {{ ok: boolean, applied: string[], skipped: string[], errors: string[] }}
 */
function ensureBundledPlugins({
  home,
  contentRoot,
  dshBin,
  profile = 'web',
  env = process.env,
  log,
  addPackage = addRegistryPackage,
  install = installProfile
} = {}) {
  const say = typeof log === 'function' ? log : () => {};
  const applied = [];
  const skipped = [];
  const errors = [];
  if (!home || !contentRoot || !dshBin) {
    return { ok: false, applied, skipped, errors: ['缺少 DSH_HOME / content 根目录 / dsh 入口，跳过随包插件'] };
  }

  const profileDir = profileDirFor(home, profile);

  // 1) 注册表插件：profile 里已经能解析到就不动（尊重用户升级 / 换源的结果）；
  //    缺的时候交给 dsh 自己安装。dsh plugin add 会顺带初始化 profile，
  //    所以首次启动也能直接装，不用等「DSH 先跑一次」。
  for (const plugin of REGISTRY_PLUGINS) {
    if (resolvable(profileDir, plugin.name)) {
      skipped.push(`${plugin.name}: 已就绪`);
      continue;
    }
    const result = addPackage({
      dshBin,
      profile,
      home,
      env,
      spec: `${plugin.name}@${plugin.spec}`,
      timeoutMs: plugin.timeoutMs
    });
    if (result.ok) {
      applied.push(`${plugin.name}: 已通过 dsh plugin add 从 npm 安装（${plugin.spec}）`);
    } else {
      const detail = tailLines(result.output);
      errors.push(`${plugin.name}: dsh plugin add 失败${result.status === 127 || /pnpm was not found/i.test(result.output) ? '（找不到 pnpm）' : ''}${detail ? `：${detail}` : ''}`);
    }
  }

  // 2) 本地插件：需要 profile 已存在才能写。注册表安装失败时 dsh 也会先初始化
  //    profile，所以这里通常已经有目录了；仍然没有就下次启动再来。
  if (!hasProfile(profileDir)) {
    for (const line of applied) say('info', `随包插件：${line}`);
    for (const line of errors) say('warn', `随包插件：${line}`);
    skipped.push('profile 尚未生成（DSH 首次启动时创建），下次启动再登记本地插件');
    return { ok: errors.length === 0, applied, skipped, errors };
  }

  let needInstall = false;
  for (const plugin of BUNDLED_PROFILE_PLUGINS) {
    const source = path.join(contentRoot, plugin.sourceDir);
    if (!fs.existsSync(path.join(source, 'package.json'))) {
      errors.push(`${plugin.name}: 随包目录缺失（${source}）`);
      continue;
    }
    const targetDir = path.join(profileDir, PROFILE_PLUGINS_DIR, plugin.name);
    let copied;
    try {
      copied = copyTree(source, targetDir);
    } catch (error) {
      errors.push(`${plugin.name}: 复制失败（${String((error && error.message) || error)}）`);
      continue;
    }
    if (copied.changed) applied.push(`${plugin.name}: 已同步到 profile（${copied.files} 个文件）`);

    const registered = registerInManifest(profileDir, {
      name: plugin.name,
      spec: `file:./${PROFILE_PLUGINS_DIR}/${plugin.name}`
    });
    if (registered.error) {
      errors.push(`${plugin.name}: ${registered.error}`);
      continue;
    }
    if (registered.changed) {
      applied.push(`${plugin.name}: 已登记进 profile（${[
        registered.addedDependency ? '依赖' : '',
        registered.addedBundle ? 'bundle' : ''
      ].filter(Boolean).join(' + ')}）`);
    }
    // 内容变了也要走一次 install：pnpm 的链接/记录以这次安装为准。
    const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
    if (manifest.dependencies[plugin.name] === `file:./${PROFILE_PLUGINS_DIR}/${plugin.name}`) {
      const moduleDir = path.join(profileDir, 'node_modules', plugin.name);
      copyTree(targetDir, moduleDir);
    } else if (registered.addedDependency || registered.addedBundle || !resolvable(profileDir, plugin.name)) {
      needInstall = true;
    } else {
      skipped.push(`${plugin.name}: 已就绪`);
    }
  }

  if (needInstall) {
    const result = install({ dshBin, profile, home, env });
    if (result.ok) {
      applied.push('pnpm install 完成');
    } else {
      const detail = tailLines(result.output);
      errors.push(`dsh plugin install 失败${detail ? `：${detail}` : ''}`);
    }
  }

  for (const line of applied) say('info', `随包插件：${line}`);
  for (const line of errors) say('warn', `随包插件：${line}`);
  return { ok: errors.length === 0, applied, skipped, errors };
}

module.exports = {
  REGISTRY_PLUGINS,
  BUNDLED_PROFILE_PLUGINS,
  ensureBundledPlugins,
  addRegistryPackage,
  installProfile,
  registerInManifest,
  resolvable,
  copyTree
};
