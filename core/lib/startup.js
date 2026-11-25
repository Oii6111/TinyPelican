'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { projectRoot } = require('./paths');

const MIN_NODE = '22.13.0';

function assertNodeVersion(version = process.versions.node) {
  const [major, minor] = String(version).split('.').map(Number);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 22 || (major === 22 && minor < 13)) {
    throw new Error(`需要 Node.js >=${MIN_NODE}（推荐 Node 24 LTS），当前为 ${version}。内置 SQLite 在 Node 22.13 起无需实验开关。`);
  }
}

function workspaceId(root) {
  return crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 12);
}

function userDirectories(env = process.env, home = os.homedir()) {
  return [env.LOCALAPPDATA, env.APPDATA, home && path.join(home, '.local', 'share')].filter(Boolean);
}

function ensureWritableDirectory(directory, filesystem = fs) {
  filesystem.mkdirSync(directory, { recursive: true });
  const probe = path.join(directory, `.tinypelican-write-${crypto.randomUUID()}`);
  filesystem.writeFileSync(probe, '', { flag: 'wx', mode: 0o600 });
  filesystem.unlinkSync(probe);
}

function selectWritableDirectory(candidates, { label = '数据目录', filesystem = fs, childDirectory = '' } = {}) {
  const failures = [];
  for (const candidate of [...new Set(candidates.filter(Boolean).map(directory => path.resolve(directory)))]) {
    try {
      ensureWritableDirectory(candidate, filesystem);
      if (childDirectory) ensureWritableDirectory(path.join(candidate, childDirectory), filesystem);
      return candidate;
    } catch (error) {
      failures.push(`${candidate}: ${error.code || error.message}`);
    }
  }
  throw new Error(`${label}不可写，请指定有写入权限的目录。\n${failures.join('\n')}`);
}

// %TEMP% 不可写的机器不少：企业管控、考试客户端、受限账户、容器里都可能遇到。
// 它坏了以后的表现完全指不到根因——PowerShell 的 Add-Type 会说「访问被拒绝」，
// SQLite 的语句日志会说「unable to open database file」。所以在启动时就把它换到
// 数据目录下的可写临时目录，所有子进程（PowerShell 截图、传感器、导入）一起受益。
function ensureTempDirectory({ env = process.env, directory, filesystem = fs, warn = console.warn } = {}) {
  const candidates = [...new Set([env.TEMP, env.TMP].filter(Boolean).map(item => path.resolve(item)))];
  for (const candidate of candidates) {
    try {
      ensureWritableDirectory(candidate, filesystem);
      return candidate;
    } catch {}
  }
  const fallback = path.join(directory, 'tmp', 'sys-temp');
  filesystem.mkdirSync(fallback, { recursive: true });
  ensureWritableDirectory(fallback, filesystem);
  env.TEMP = fallback;
  env.TMP = fallback;
  warn(`[启动] 系统临时目录不可写，已改用 ${fallback}`);
  return fallback;
}

// 给 PowerShell 子进程用的环境：强制指定一个可写的 TEMP/TMP。
// PowerShell 的 Add-Type 要先把 C# 编译到临时目录，%TEMP% 不可写时只会报
// 「对路径 …\Temp\xxxx.tmp 的访问被拒绝」，完全看不出是临时目录的问题。
function powershellEnv(env = process.env) {
  const base = env.XIAOTIHU_DATA_DIR || projectRoot();
  const directory = path.join(base, 'tmp', 'sys-temp');
  fs.mkdirSync(directory, { recursive: true });
  return { ...env, TEMP: directory, TMP: directory };
}

function initializeRuntime({ root = projectRoot(), env = process.env, filesystem = fs, home = os.homedir(), packaged = false, warn = console.warn } = {}) {
  assertNodeVersion();
  const explicit = env.XIAOTIHU_DATA_DIR;
  const preferred = packaged ? path.join(env.APPDATA || home, 'xiaotihu') : root;
  const fallbacks = userDirectories(env, home).map(directory => path.join(directory, packaged ? 'TinyPelican' : 'TinyPelican-dev', ...(packaged ? [] : [workspaceId(root)]), 'data'));
  const directory = selectWritableDirectory(explicit ? [explicit] : [preferred, ...fallbacks], { filesystem, label: 'XIAOTIHU_DATA_DIR' });
  env.XIAOTIHU_DATA_DIR = directory;
  if (!explicit && directory !== path.resolve(preferred)) warn(`[启动] 项目目录不可写，数据目录改为 ${directory}`);
  const config = path.join(directory, 'config.json');
  try {
    filesystem.copyFileSync(path.join(root, 'config.example.json'), config, fs.constants.COPYFILE_EXCL);
    warn(`[启动] 已创建 ${config}，请在「设置 → 模型服务」填写 API Key 与模型名。`);
  } catch (error) {
    if (error.code !== 'EEXIST') throw new Error(`无法初始化配置 ${config}: ${error.message}`);
  }
  // DSH_HOME 必须属于小鹈鹕自己。从 DSH / IDE 托管的终端里启动时，环境里带着宿主 DSH 的
  // DSH_HOME（通常是 ~/.dsh），沿用它会把自己的 preset、插件、settings.yaml 全写进别人的
  // profile —— 随包插件还会因为宿主的 pnpm lockfile 对不上而安装失败。
  // 要显式指定请用 XIAOTIHU_DSH_HOME。
  const inheritedHome = env.DSH_HOME;
  if (!env.XIAOTIHU_DSH_HOME) {
    env.XIAOTIHU_DSH_HOME = path.join(directory, packaged || directory !== path.resolve(root) ? 'dsh-home' : 'agent/dsh-home');
  }
  if (inheritedHome && path.resolve(inheritedHome) !== path.resolve(env.XIAOTIHU_DSH_HOME)) {
    warn(`[启动] 已忽略继承的 DSH_HOME=${inheritedHome}（那是宿主 DSH 的数据目录）；如需指定内置 DSH 的数据目录，请用 XIAOTIHU_DSH_HOME`);
  }
  env.DSH_HOME = env.XIAOTIHU_DSH_HOME;
  selectWritableDirectory([env.DSH_HOME], { filesystem, label: 'DSH_HOME' });
  const tempDir = ensureTempDirectory({ env, directory, filesystem, warn });
  return { dataDir: directory, config, dshHome: env.DSH_HOME, tempDir };
}

module.exports = { MIN_NODE, assertNodeVersion, workspaceId, userDirectories, ensureWritableDirectory, selectWritableDirectory, ensureTempDirectory, powershellEnv, initializeRuntime };

if (require.main === module) {
  try {
    console.log(JSON.stringify(initializeRuntime()));
  } catch (error) {
    console.error(`[启动失败] ${error.message}`);
    process.exitCode = 1;
  }
}
