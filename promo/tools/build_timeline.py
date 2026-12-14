import json, os, subprocess, array

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FF = os.path.join(BASE, '.pydeps', 'imageio_ffmpeg', 'binaries', 'ffmpeg-win-x86_64-v9.0.2.exe')
SR = 48000

def span(path):
    p = subprocess.run([FF, '-v', 'error', '-i', path, '-f', 's16le', '-ac', '1', '-ar', str(SR), '-'], capture_output=True)
    a = array.array('h')
    a.frombytes(p.stdout[:len(p.stdout) // 2 * 2])
    win = SR // 100
    env = [max(abs(x) for x in a[i:i + win]) for i in range(0, len(a), win) if a[i:i + win]]
    thr = max(max(env) * 0.02, 150)
    idx = [i for i, v in enumerate(env) if v > thr]
    return idx[0] / 100, (idx[-1] + 1) / 100

tl = json.load(open(os.path.join(BASE, 'timeline.json'), encoding='utf-8'))
for v in tl['vo']:
    s, e = span(os.path.join(BASE, 'audio', v['file']))
    v['speechIn'] = round(v['start'] + s, 3)
    v['speechOut'] = round(v['start'] + e, 3)
    v['subIn'] = round(v['start'] + s - 0.08, 3)
    v['subOut'] = round(v['start'] + e + 0.35, 3)
    v['trimIn'] = round(max(0, s - 0.04), 3)
    v['trimOut'] = round(e + 0.08, 3)
    print(v['file'], v['speechIn'], v['speechOut'], v['text'])
last = max(v['speechOut'] for v in tl['vo'])
print('last speech ends', last, 'duration', tl['duration'], 'tail', round(tl['duration'] - last, 2))
with open(os.path.join(BASE, 'timeline.js'), 'w', encoding='utf-8') as f:
    f.write('window.TIMELINE = ' + json.dumps(tl, ensure_ascii=False) + ';\n')
