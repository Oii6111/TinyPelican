import os, subprocess, sys, json
from PIL import Image, ImageDraw, ImageFont
BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FF = os.path.join(BASE, '.pydeps', 'imageio_ffmpeg', 'binaries', 'ffmpeg-win-x86_64-v9.0.2.exe')
video = sys.argv[2] if len(sys.argv) > 2 else os.path.join(BASE, 'build', 'video.mp4')
out = os.path.join(BASE, 'build', 'qa' if len(sys.argv) <= 2 else 'qa_final')
os.makedirs(out, exist_ok=True)
times = [float(x) for x in sys.argv[1].split(',')]
paths = []
for t in times:
    p = os.path.join(out, 'q%06.2f.png' % t)
    subprocess.run([FF, '-y', '-v', 'error', '-ss', str(t), '-i', video, '-frames:v', '1', p], check=True)
    paths.append(p)
W, H = 960, 540
font = ImageFont.truetype('C:/Windows/Fonts/arialbd.ttf', 26)
per = 6
for s in range(0, len(paths), per):
    chunk = paths[s:s + per]
    rows = (len(chunk) + 1) // 2
    sheet = Image.new('RGB', (W * 2, H * rows), (20, 20, 20))
    for i, f in enumerate(chunk):
        im = Image.open(f).convert('RGB').resize((W, H), Image.LANCZOS)
        d = ImageDraw.Draw(im)
        d.rectangle([0, 0, 150, 36], fill=(0, 0, 0))
        d.text((8, 4), os.path.basename(f).replace('.png', ''), fill=(255, 255, 0), font=font)
        sheet.paste(im, ((i % 2) * W, (i // 2) * H))
    name = os.path.join(out, 'sheet%d.jpg' % (s // per + 1))
    sheet.save(name, quality=90)
    print('saved', name)
p = subprocess.run([FF, '-hide_banner', '-nostats', '-i', video, '-f', 'null', '-'], capture_output=True)
err = p.stderr.decode('utf8', 'ignore')
for line in err.splitlines():
    if 'Duration' in line or 'Stream' in line:
        print(line.strip())
print('size MB', round(os.path.getsize(video) / 1048576, 2))
