#!/usr/bin/env python3
"""Square 1:1 hero image from the real home screenshot."""
from PIL import Image, ImageDraw, ImageFont
import os, sys
root = os.path.join(os.path.dirname(__file__), "..")
shot_path = sys.argv[1]
out_path = sys.argv[2]
S = 1600
img = Image.new("RGB", (S, S), (11, 16, 32))
d = ImageDraw.Draw(img)
for y in range(S):
    t = y / S
    d.line([(0, y), (S, y)], fill=(int(11 + 25 * t), int(16 + 8 * t), int(32 + 55 * t)))
icon = Image.open(os.path.join(root, "assets/icon.png")).convert("RGBA").resize((150, 150))
img.paste(icon, (90, 80), icon)
def font(size, bold=True):
    for p in ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold else
              "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"]:
        if os.path.exists(p):
            return ImageFont.truetype(p, size)
    return ImageFont.load_default()
d.text((275, 92), "Pairvelo", font=font(104), fill=(238, 242, 255))
d.text((278, 212), "Pair. Control. Locally.", font=font(46), fill=(45, 226, 196))
d.text((92, 292), "Free remote control on your own Wi-Fi — Windows, macOS, Linux.",
       font=font(40, bold=False), fill=(154, 167, 199))
shot = Image.open(shot_path).convert("RGB")
w = 1420
h = int(shot.height * w / shot.width)
shot = shot.resize((w, h))
# crop bottom if needed to fit
max_h = S - 400
if h > max_h:
    shot = shot.crop((0, 0, w, max_h))
mask = Image.new("L", shot.size, 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, shot.width, shot.height], radius=28, fill=255)
img.paste(shot, (90, 380), mask)
d.rounded_rectangle([90, 380, 90 + shot.width, 380 + shot.height], radius=28,
                    outline=(70, 90, 140), width=3)
img.save(out_path)
print("wrote", out_path, img.size)
