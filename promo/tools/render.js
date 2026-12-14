const { app, BrowserWindow } = require('electron');
const path = require('path'); const fs = require('fs'); const { spawn } = require('child_process');
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('force-device-scale-factor', '1');
const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
function arg(name, def) { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : def; }
const W = 1920, H = 1080;
const FF = arg('ffmpeg', path.join(ROOT, '.pydeps', 'imageio_ffmpeg', 'binaries', 'ffmpeg-win-x86_64-v9.0.2.exe'));
app.whenReady().then(async () => {
  const TL = JSON.parse(fs.readFileSync(path.join(ROOT, 'timeline.json'), 'utf8'));
  const FPS = TL.fps;
  const win = new BrowserWindow({ width: W, height: H, show: false, frame: false, webPreferences: { offscreen: true, backgroundThrottling: false } });
  win.setContentSize(W, H);
  await win.loadURL('file://' + path.join(ROOT, 'film.html'));
  await win.webContents.executeJavaScript('window.__ready');
  const seek = async (t) => {
    await win.webContents.executeJavaScript('window.__seek(' + t + ')');
    await win.webContents.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))');
  };
  const framesArg = arg('frames', null);
  if (framesArg) {
    const dir = path.join(ROOT, 'build', 'preview'); fs.mkdirSync(dir, { recursive: true });
    for (const s of framesArg.split(',')) {
      const t = parseFloat(s);
      await seek(t);
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(dir, 't' + t.toFixed(2).padStart(6, '0') + '.png'), img.toPNG());
    }
    console.log('preview done');
  } else {
    const out = arg('out', path.join(ROOT, 'build', 'video.mp4'));
    const from = parseFloat(arg('from', '0')), to = parseFloat(arg('to', String(TL.duration)));
    const f0 = Math.round(from * FPS), f1 = Math.round(to * FPS);
    const ff = spawn(FF, ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', W + 'x' + H, '-r', String(FPS), '-i', '-', '-an', '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] });
    const done = new Promise((res, rej) => { ff.on('close', code => code === 0 ? res() : rej(new Error('ffmpeg exit ' + code))); });
    const t0 = Date.now();
    for (let f = f0; f < f1; f++) {
      await seek(f / FPS);
      const img = await win.webContents.capturePage();
      const buf = img.toBitmap();
      if (!ff.stdin.write(buf)) await new Promise(r => ff.stdin.once('drain', r));
      if ((f - f0) % 150 === 0) console.log('frame', f, '/', f1, ((Date.now() - t0) / 1000).toFixed(0) + 's');
    }
    ff.stdin.end();
    await done;
    console.log('video done', out, 'frames', f1 - f0, 'sec', ((Date.now() - t0) / 1000).toFixed(0));
  }
  app.quit();
}).catch(e => { console.error('ERR', e && e.stack || e); app.quit(1); });
