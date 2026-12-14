import json, os, subprocess, array, math, sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FF = os.path.join(BASE, '.pydeps', 'imageio_ffmpeg', 'binaries', 'ffmpeg-win-x86_64-v9.0.2.exe')
A = os.path.join(BASE, 'audio')
BUILD = os.path.join(BASE, 'build')
tl = json.loads(open(os.path.join(BASE, 'timeline.js'), encoding='utf-8').read().split('=', 1)[1].strip().rstrip(';'))
SR = 48000
DUR = tl['duration']
import argparse
ap = argparse.ArgumentParser()
ap.add_argument('--target', type=float, default=-15.0)
ap.add_argument('--duck', type=float, default=0.3)
ap.add_argument('--music', type=float, default=-20.0)
ARGS = ap.parse_args()

def run(args):
    p = subprocess.run([FF] + args, capture_output=True)
    if p.returncode != 0:
        sys.stderr.write(p.stderr.decode('utf8', 'ignore')[-3000:])
        raise SystemExit('ffmpeg failed')
    return p

def measure(path):
    p = run(['-hide_banner', '-nostats', '-i', path, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'])
    err = p.stderr.decode('utf8', 'ignore')
    d = json.loads(err[err.rfind('{'):err.rfind('}') + 1])
    return float(d['input_i']), float(d['input_tp']), float(d['input_lra'])

def rms_db(path, a, b):
    p = run(['-v', 'error', '-ss', str(a), '-t', str(b - a), '-i', path, '-f', 's16le', '-ac', '1', '-ar', str(SR), '-'])
    x = array.array('h')
    x.frombytes(p.stdout[:len(p.stdout) // 2 * 2])
    if not x:
        return -120.0
    return round(10 * math.log10(sum(v * v for v in x) / len(x) / 32768.0 ** 2 + 1e-12), 1)

VO = tl['vo']
inputs = []
for v in VO:
    inputs += ['-i', os.path.join(A, v['file'])]
inputs += ['-i', os.path.join(A, 'music_c.mp3'), '-i', os.path.join(A, 'music_d.mp3')]
NM = len(VO)

def vo_chain(gain_db):
    parts = []
    for i, v in enumerate(VO):
        d = v['trimOut'] - v['trimIn']
        ms = int(round((v['start'] + v['trimIn']) * 1000))
        parts.append('[{i}:a]atrim=start={ti}:end={to},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.03,afade=t=out:st={fo}:d=0.06,adelay=delays={ms}:all=1,aresample={sr},aformat=sample_fmts=fltp:channel_layouts=stereo[v{i}]'.format(
            i=i, ti=v['trimIn'], to=v['trimOut'], fo=round(d - 0.06, 3), ms=ms, sr=SR))
    parts.append(''.join('[v%d]' % i for i in range(NM)) + 'amix=inputs=%d:normalize=0:duration=longest,acompressor=threshold=0.25:ratio=2.5:attack=5:release=100' % NM + (',volume=%sdB[vo]' % gain_db if gain_db else '[vo]'))
    return ';'.join(parts)

COMP = 'acompressor=threshold=0.025:ratio=3:attack=150:release=1200'

def cue_pre(inp, idx, g):
    if idx == 0:
        return '[{i}:a]atrim=start=0.9:end=52.8,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.3,afade=t=out:st=50.4:d=2.4,{c},aresample={sr},aformat=sample_fmts=fltp:channel_layouts=stereo,volume={g}dB'.format(i=inp, c=COMP, sr=SR, g=g)
    return '[{i}:a]atrim=start=0:end=35.61,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=1.6,afade=t=out:st=34.9:d=0.7,adelay=delays=50600:all=1,{c},aresample={sr},aformat=sample_fmts=fltp:channel_layouts=stereo,volume={g}dB'.format(i=inp, c=COMP, sr=SR, g=g)

def music_chain(gc, gd):
    terms = []
    for v in VO:
        a, b = v['speechIn'], v['speechOut']
        terms.append('clip((t-{a})/0.35,0,1)*clip(({b}-t)/0.6,0,1)'.format(a=round(a - 0.25, 3), b=round(b + 0.55, 3)))
    expr = terms[0]
    for term in terms[1:]:
        expr = 'max(' + expr + ',' + term + ')'
    expr = '1-(1-' + str(ARGS.duck) + ')*' + expr
    mus = "[c1][c2]amix=inputs=2:normalize=0:duration=longest,volume='" + expr + "':eval=frame[mus]"
    return ';'.join([cue_pre(NM, 0, gc) + '[c1]', cue_pre(NM + 1, 1, gd) + '[c2]', mus])

def build(out, gvo, gc, gd, post):
    graph = ';'.join([vo_chain(gvo), music_chain(gc, gd), '[vo][mus]amix=inputs=2:normalize=0:duration=longest' + (',volume=%sdB' % post if post else '') + ',alimiter=limit=0.89:level=disabled[out]'])
    run(['-y', '-v', 'error'] + inputs + ['-filter_complex', graph, '-map', '[out]', '-t', str(DUR), '-ar', str(SR), '-c:a', 'pcm_f32le', out])

# 1) VO loudness
build(os.path.join(BUILD, 'vo_only.wav'), 0, -60, -60, 0)
ivo, tvo, _ = measure(os.path.join(BUILD, 'vo_only.wav'))
gvo = round(-17.0 - ivo, 2)
# 2) music loudness
def cue_only(idx, out):
    src = os.path.join(A, 'music_c.mp3' if idx == 0 else 'music_d.mp3')
    run(['-y', '-v', 'error', '-i', src, '-filter_complex', cue_pre(0, idx, 0) + '[out]', '-map', '[out]', '-ar', str(SR), '-c:a', 'pcm_f32le', out])

cue_only(0, os.path.join(BUILD, 'cue1.wav'))
cue_only(1, os.path.join(BUILD, 'cue2.wav'))
ic, tpc, _ = measure(os.path.join(BUILD, 'cue1.wav'))
id_, tpd, _ = measure(os.path.join(BUILD, 'cue2.wav'))
gc = round(min(ARGS.music - ic, -1.5 - tpc), 2)
gd = round(min(ARGS.music - id_, -1.5 - tpd), 2)
print('vo I', ivo, 'TP', tvo, 'gain', gvo)
print('music_c I', ic, 'TP', tpc, 'gain', gc, '| music_d I', id_, 'TP', tpd, 'gain', gd)
# 3) pre-mix, measure, normalize
build(os.path.join(BUILD, 'mix_pre.wav'), gvo, gc, gd, 0)
im, tpm, lram = measure(os.path.join(BUILD, 'mix_pre.wav'))
post = round(ARGS.target - im, 2)
print('pre-mix I', im, 'TP', tpm, 'LRA', lram, 'post gain', post)
final = os.path.join(BUILD, 'mix.wav')
build(final, gvo, gc, gd, post)
i2, tp2, lra2 = measure(final)
print('final I', i2, 'TP', tp2, 'LRA', lra2)
# 4) report levels
print('VO windows RMS:', [rms_db(final, v['speechIn'], v['speechOut']) for v in VO])
gaps = []
prev = 0.0
for v in VO:
    if v['speechIn'] - prev > 0.4:
        gaps.append((round(prev, 2), round(v['speechIn'], 2), rms_db(final, prev, v['speechIn'])))
    prev = v['speechOut']
gaps.append((round(prev, 2), DUR, rms_db(final, prev, DUR)))
print('gaps RMS:', gaps)
print('tail last 1.5s:', rms_db(final, DUR - 1.5, DUR))
