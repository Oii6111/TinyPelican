import os, subprocess, array, json, math
import numpy as np

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FF = os.path.join(BASE, '.pydeps', 'imageio_ffmpeg', 'binaries', 'ffmpeg-win-x86_64-v9.0.2.exe')
SR = 22050

def load(path):
    p = subprocess.run([FF, '-v', 'error', '-i', path, '-f', 's16le', '-ac', '1', '-ar', str(SR), '-'], capture_output=True)
    return np.frombuffer(p.stdout[:len(p.stdout) // 2 * 2], dtype=np.int16).astype(np.float32) / 32768.0

def stft(x, n=2048, hop=512):
    win = np.hanning(n).astype(np.float32)
    nfr = 1 + (len(x) - n) // hop
    idx = np.arange(n)[None, :] + hop * np.arange(nfr)[:, None]
    return np.abs(np.fft.rfft(x[idx] * win, axis=1))

def db(v):
    return round(20 * math.log10(max(float(v), 1e-6)), 1)

MAJ = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MIN = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

for f in ['music_a.mp3', 'music_b.mp3', 'music_c.mp3', 'music_d.mp3', 'music_e.mp3']:
    x = load(os.path.join(BASE, 'audio', f))
    dur = len(x) / SR
    rms = [db(np.sqrt(np.mean(x[i:i + 2 * SR] ** 2))) for i in range(0, len(x), 2 * SR)]
    S = stft(x)
    flux = np.maximum(0, np.diff(S, axis=0)).sum(axis=1)
    flux = flux - flux.mean()
    ac = np.correlate(flux, flux, mode='full')[len(flux) - 1:]
    fps = SR / 512
    lags = np.arange(int(fps * 60 / 180), int(fps * 60 / 60))
    best = lags[np.argmax(ac[lags])]
    bpm = round(60 * fps / best, 1)
    freqs = np.fft.rfftfreq(2048, 1 / SR)
    band = (freqs > 55) & (freqs < 2000)
    pc = np.round(12 * np.log2(freqs[band] / 440.0) + 69).astype(int) % 12
    chroma = np.zeros(12)
    for k in range(12):
        chroma[k] = S[:, band][:, pc == k].sum()
    chroma = chroma / chroma.sum()
    best_key, best_c = None, -9
    for k in range(12):
        for name, prof in (('maj', MAJ), ('min', MIN)):
            c = np.corrcoef(np.roll(prof, k), chroma)[0, 1]
            if c > best_c:
                best_c, best_key = c, NAMES[k] + ' ' + name
    tail = {str(s): db(np.sqrt(np.mean(x[-int(s * SR):] ** 2))) for s in (0.5, 1, 2, 3)}
    print(f, 'dur', round(dur, 2), 'bpm', bpm, 'key', best_key, round(best_c, 2))
    print('  rms/2s:', rms)
    print('  tail:', tail)
