'use strict';
const fs = require('node:fs');
const p = require('node:path').win32;

function outside(dir, root) {
  const rel = p.relative(root, dir);
  return rel === '..' || rel.startsWith('..\\') || p.isAbsolute(rel);
}

// Probe with the launcher's actual Windows token: accessSync/existence does not
// prove that the embedded DSH can create a spill directory at this integrity level.
function probeTemp(dir, roots) {
  const canonical = path => fs.realpathSync.native(path);
  let parent = dir;
  while (!fs.existsSync(parent) && p.dirname(parent) !== parent) parent = p.dirname(parent);
  const resolved = p.resolve(canonical(parent), p.relative(parent, dir));
  if (roots.some(root => !outside(resolved, canonical(root)))) throw new Error('实际路径落在工作区内');
  fs.mkdirSync(dir, { recursive: true });
  const probe = fs.mkdtempSync(p.join(dir, 'tinypelican-probe-'));
  fs.rmdirSync(probe);
}

function windowsDshTemp(env, roots, probe = probeTemp) {
  const candidates = [env.TEMP, env.TMP, env.LOCALAPPDATA && p.join(env.LOCALAPPDATA, 'Temp'),
    env.USERPROFILE && p.join(env.USERPROFILE, 'AppData', 'LocalLow', 'TinyPelican', 'dsh-temp')];
  const errors = [];
  for (const dir of new Set(candidates)) {
    if (!dir || !p.isAbsolute(dir) || !roots.every(root => outside(dir, root))) continue;
    try { probe(dir, roots); return p.normalize(dir); }
    catch (e) { errors.push(`${dir}: ${e.code || e.message}`); }
  }
  throw new Error(`DSH 找不到工作区外可创建子目录的 Windows 临时目录：${errors.join('；') || '没有可用路径'}`);
}
module.exports = { windowsDshTemp };
