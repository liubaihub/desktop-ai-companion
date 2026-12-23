# -*- coding: utf-8 -*-
"""生成应用图标:渐变圆角底 + 猫脸 + 声波 -> assets/icon.ico(16-256) + assets/icon.png。

用法:python scripts/make_icon.py   (需要 pillow: pip install pillow)
"""
import math
import os

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS = os.path.join(ROOT, "assets")
S = 1024  # 2x 超采样画布

C_TOP = (91, 140, 255)     # #5B8CFF
C_BOT = (155, 92, 246)     # #9B5CF6
RADIUS = int(S * 0.22)


def rounded_mask(size, radius):
    m = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(m)
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return m


def base_gradient():
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    px = img.load()
    for y in range(S):
        t = y / (S - 1)
        r = int(C_TOP[0] + (C_BOT[0] - C_TOP[0]) * t)
        g = int(C_TOP[1] + (C_BOT[1] - C_TOP[1]) * t)
        b = int(C_TOP[2] + (C_BOT[2] - C_TOP[2]) * t)
        for x in range(S):
            px[x, y] = (r, g, b, 255)
    # 左上高光
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([-S * 0.35, -S * 0.45, S * 0.55, S * 0.35], fill=(255, 255, 255, 46))
    img = Image.alpha_composite(img, glow)
    return img


def draw_cat(img):
    d = ImageDraw.Draw(img)
    cx, cy = S * 0.5, S * 0.42
    hr = S * 0.235  # 头半径

    # 耳朵(圆角三角形:三角 + 顶点圆)
    for sx in (-1, 1):
        ex, ey = cx + sx * hr * 0.72, cy - hr * 0.92
        tri = [
            (cx + sx * hr * 0.18, cy - hr * 0.72),
            (cx + sx * hr * 0.95, cy - hr * 1.52),
            (cx + sx * hr * 1.02, cy - hr * 0.52),
        ]
        d.polygon(tri, fill=(255, 255, 255, 255))
        d.ellipse([ex - S * 0.055, ey - S * 0.055, ex + S * 0.055, ey + S * 0.055],
                  fill=(255, 255, 255, 255))
        # 内耳
        inner = [(p[0] + (cx - p[0]) * 0.42, p[1] + (cy - p[1]) * 0.42) for p in tri]
        d.polygon(inner, fill=(255, 168, 190, 255))

    # 头
    d.ellipse([cx - hr, cy - hr, cx + hr, cy + hr], fill=(255, 255, 255, 255))

    # 眼睛(亮瞳 + 高光)
    er = S * 0.045
    for sx in (-1, 1):
        ex, ey = cx + sx * hr * 0.42, cy - hr * 0.05
        d.ellipse([ex - er, ey - er, ex + er, ey + er], fill=(52, 58, 84, 255))
        d.ellipse([ex - er * 0.35, ey - er * 0.55, ex + er * 0.15, ey - er * 0.05],
                  fill=(255, 255, 255, 255))
    # 腮红
    for sx in (-1, 1):
        bx, by = cx + sx * hr * 0.68, cy + hr * 0.28
        d.ellipse([bx - S * 0.032, by - S * 0.02, bx + S * 0.032, by + S * 0.02],
                  fill=(255, 170, 190, 130))
    # 鼻子 + 微笑
    nx, ny = cx, cy + hr * 0.26
    nr = S * 0.014
    d.ellipse([nx - nr, ny - nr, nx + nr, ny + nr], fill=(255, 140, 165, 255))
    arc_box = [nx - S * 0.045, ny - S * 0.01, nx + S * 0.045, ny + S * 0.075]
    d.arc(arc_box, start=20, end=160, fill=(90, 96, 122, 255), width=int(S * 0.011))


def draw_waves(img):
    """声波:5 根圆头竖条(voice motif)。"""
    d = ImageDraw.Draw(img)
    bw = S * 0.038
    gap = S * 0.028
    heights = [0.10, 0.17, 0.24, 0.15, 0.09]
    total_w = 5 * bw + 4 * gap
    x0 = (S - total_w) / 2
    base_y = S * 0.80
    for i, h in enumerate(heights):
        x = x0 + i * (bw + gap)
        y1 = base_y - h * S / 2
        y2 = base_y + h * S / 2
        d.rounded_rectangle([x, y1, x + bw, y2], radius=bw / 2,
                            fill=(255, 255, 255, 235))


def main():
    os.makedirs(ASSETS, exist_ok=True)
    img = base_gradient().convert("RGBA")
    draw_cat(img)
    draw_waves(img)
    img = img.putalpha(rounded_mask(S, RADIUS)) if False else Image.composite(
        img, Image.new("RGBA", (S, S), (0, 0, 0, 0)), rounded_mask(S, RADIUS))

    png512 = img.resize((512, 512), Image.LANCZOS)
    png512.save(os.path.join(ASSETS, "icon.png"))

    ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64),
                 (128, 128), (256, 256)]
    img.resize((256, 256), Image.LANCZOS).save(
        os.path.join(ASSETS, "icon.ico"), sizes=ico_sizes)
    # 兼容旧引用命名
    png512.save(os.path.join(ASSETS, "companion.png"))
    print("icon ->", os.path.join(ASSETS, "icon.ico"), "& icon.png")


if __name__ == "__main__":
    main()
