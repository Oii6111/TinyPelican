import sys, os
from PIL import Image, ImageDraw, ImageFont
files = sys.argv[2:]
out = sys.argv[1]
W, H = 960, 540
cols = 2
rows = (len(files) + 1) // 2
sheet = Image.new('RGB', (W * cols, H * rows), (20, 20, 20))
font = ImageFont.truetype('C:/Windows/Fonts/arialbd.ttf', 26)
for i, f in enumerate(files):
    im = Image.open(f).convert('RGB').resize((W, H), Image.LANCZOS)
    d = ImageDraw.Draw(im)
    label = os.path.basename(f).replace('.png', '')
    d.rectangle([0, 0, 150, 36], fill=(0, 0, 0))
    d.text((8, 4), label, fill=(255, 255, 0), font=font)
    sheet.paste(im, ((i % cols) * W, (i // cols) * H))
sheet.save(out, quality=90)
print('saved', out, sheet.size)
