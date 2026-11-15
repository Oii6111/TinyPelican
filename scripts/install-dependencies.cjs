'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const npmCli = process.env.npm_execpath;
const env = {
  ...process.env,
  ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
  ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/'
};

function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}

if (!npmCli) throw new Error('Run npm install from the project root.');
run([npmCli, '--prefix', 'packaging/vendor', 'install', '--include=dev']);
run([path.join(root, 'scripts/patch-vendor-dsh.js')]);
run([npmCli, '--prefix', 'app', 'install', '--include=dev']);
run(['-e', 'require("./app/node_modules/electron")']);
