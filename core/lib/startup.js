'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { projectRoot } = require('./paths');
const Module = require('node:module');

const vendorModules = path.resolve(__dirname, '../../packaging/vendor/node_modules');
if (fs.existsSync(vendorModules)) {
  process.env.NODE_PATH = [...new Set([vendorModules, ...(process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean)])].join(path.delimiter);
  Module._initPaths();
}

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

function initializeRuntime({ root = projectRoot(), env = process.env, filesystem = fs, home = os.homedir(), packaged = false, warn = console.warn, dataDir = '' } = {}) {
  assertNodeVersion();
  const explicit = env.XIAOTIHU_DATA_DIR;
  const preferred = packaged ? path.join(env.APPDATA || home, 'xiaotihu') : root;
  const fallbacks = userDirectories(env, home).map(directory => path.join(directory, packaged ? 'TinyPelican' : 'TinyPelican-dev', ...(packaged ? [] : [workspaceId(root)]), 'data'));
  const directory = selectWritableDirectory(explicit ? [explicit] : dataDir ? [dataDir] : [preferred, ...fallbacks], { filesystem, label: 'XIAOTIHU_DATA_DIR' });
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
  return { dataDir: directory, config, dshHome: env.DSH_HOME };
}

module.exports = { MIN_NODE, assertNodeVersion, workspaceId, userDirectories, ensureWritableDirectory, selectWritableDirectory, initializeRuntime };

if (require.main === module) {
  try {
    console.log(JSON.stringify(initializeRuntime()));
  } catch (error) {
    console.error(`[启动失败] ${error.message}`);
    process.exitCode = 1;
  }
}
