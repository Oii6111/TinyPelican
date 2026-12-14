import json, os, subprocess, array, sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FF = os.path.join(BASE, '.pydeps', 'imageio_ffmpeg', 'binaries', 'ffmpeg-win-x86_64-v9.0.2.exe')
SR = 48000

def decode(path, ch=1):
    p = subprocess.run([FF, '-v', 'error', '-i', path, '-f', 's16le', '-ac', str(ch), '-ar', str(SR), '-'], capture_output=True)
    if p.returncode != 0:
        raise SystemExit(p.stderr.decode('utf8', 'ignore'))
    a = array.array('h')
    a.frombytes(p.stdout[:len(p.stdout) // 2 * 2])
    return a

def analyze(path):
    a = decode(path)
    n = len(a)
    win = SR // 100
    env = []
    for i in range(0, n, win):
        seg = a[i:i + win]
        if not seg:
            break
        env.append(max(abs(x) for x in seg))
    peak = max(env) if env else 0
    thr = max(peak * 0.02, 150)
    idx = [i for i, v in enumerate(env) if v > thr]
    start = idx[0] / 100 if idx else 0
    end = (idx[-1] + 1) / 100 if idx else 0
    seg = a[int(start * SR):int(end * SR)]
    rms = (sum(x * x for x in seg) / len(seg)) ** 0.5 if seg else 0
    return {'file': os.path.basename(path), 'dur': round(n / SR, 3), 'speech_start': round(start, 3),
            'speech_end': round(end, 3), 'peak': peak, 'rms': round(rms, 1)}

out = {}
for f in sorted(os.listdir(os.path.join(BASE, 'audio'))):
    if f.endswith('.mp3'):
        try:
            out[f] = analyze(os.path.join(BASE, 'audio', f))
        except SystemExit as e:
            out[f] = {'error': str(e)}
print(json.dumps(out, ensure_ascii=False, indent=1))
