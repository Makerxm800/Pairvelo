#!/usr/bin/env python3
"""Original Pairvelo icon: two overlapping rounded screens with a pairing
link arc and cursor, on a deep teal-violet gradient. Drawn from scratch."""
from PIL import Image, ImageDraw
import math, os

S = 1024
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# background rounded square with vertical gradient
top, bottom = (18, 184, 166), (99, 62, 222)  # teal -> violet
grad = Image.new("RGB", (1, S))
for y in range(S):
    t = y / (S - 1)
    grad.putpixel((0, y), tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)))
grad = grad.resize((S, S))
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([8, 8, S - 8, S - 8], radius=210, fill=255)
img.paste(grad, (0, 0), mask)
d = ImageDraw.Draw(img)

# back screen (offset, translucent white outline)
d.rounded_rectangle([300, 210, 830, 600], radius=56, outline=(255, 255, 255, 150), width=26)
# front screen (filled dark glass)
d.rounded_rectangle([190, 330, 720, 720], radius=56, fill=(13, 20, 38, 255), outline=(255, 255, 255, 255), width=26)
# screen stand
d.line([455, 720, 455, 800], fill=(255, 255, 255, 255), width=30)
d.line([330, 812, 580, 812], fill=(255, 255, 255, 255), width=30)

# pairing dots + arc between screens
for cx, cy in [(330, 470), (455, 470), (580, 470)]:
    d.ellipse([cx - 34, cy - 34, cx + 34, cy + 34], fill=(45, 226, 196, 255))
d.arc([250, 250, 860, 700], start=300, end=60, fill=(255, 255, 255, 220), width=20)

# cursor arrow bottom-right
cx, cy = 640, 620
pts = [(cx, cy), (cx, cy + 210), (cx + 58, cy + 158), (cx + 96, cy + 238),
       (cx + 140, cy + 218), (cx + 102, cy + 140), (cx + 168, cy + 140)]
d.polygon(pts, fill=(255, 255, 255, 255), outline=(13, 20, 38, 255), width=10)

root = os.path.join(os.path.dirname(__file__), "..")
for rel, size in [("build/icon.png", 1024), ("assets/icon.png", 512),
                  ("assets/icon-256.png", 256), ("assets/icon-128.png", 128),
                  ("assets/icon-64.png", 64), ("assets/icon-32.png", 32),
                  ("assets/icon-16.png", 16), ("docs/icon.png", 256)]:
    path = os.path.join(root, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.resize((size, size), Image.LANCZOS).save(path)
    print("wrote", rel)
