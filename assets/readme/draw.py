#!/usr/bin/env python3
"""Draws the README banner and pipeline art, pixel by pixel. Needs Pillow.

    python3 assets/readme/draw.py            # writes a loop and a still for the banner and each stage

Keep it calm: move things smoothly, never flicker, and let only a little move at once.
"""
import math, random
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

W, H, SCALE, FRAMES, MOVE, MS = 480, 160, 3, 64, 26, 110   # items move for MOVE frames, then the crew works
HERE = Path(__file__).parent
P = dict(ink='#120c1f', night='#1a1230', night2='#231741', plum='#33205a', plum2='#472b70', wall='#2a1a49', 
         brick='#3a2560', steel='#6d6590', steel2='#a7a0c4', dark='#1d1433', cream='#fff4df', paper='#f4e6c8', line='#b69f7c',
         orange='#ff8a2a', hot='#ffc247', ember='#d9531e', rust='#8f3218', green='#5fe08a', green2='#23935a', blue='#4f8fe8', blue2='#234f9e',
         body='#efe4f7', shade='#b7a6cf', shade2='#83719f', glow='#5a2f55', brass='#c98a35', brass2='#7d4d22', brass3='#f0bd62',
         sky='#74aef2', sky2='#3d6fbd', sun='#ffcb52', sun2='#c4832c', mint='#74d8a0', mint2='#37906a', rose='#ee8fb8', rose2='#a84f80')
STATIONS = [142, 222, 302, 382]
STEP = 80
BELT = 132


def rect(d, x, y, w, h, c): d.rectangle([x, y, x + w - 1, y + h - 1], fill=P.get(c, c))


def backdrop():
    im = Image.new('RGB', (W, H), P['night']); d = ImageDraw.Draw(im); r = random.Random(7)
    rect(d, 0, 0, W, 60, 'ink'); 
    for y in range(40, 76, 2):                       # dithered sky
        for x in range((y // 2) % 2 * 2, W, 4): im.putpixel((x, y), tuple(int(P['night2'][i:i+2], 16) for i in (1, 3, 5)))
    pts = [(0, 92)]                                   # distant hills
    for x in range(0, W + 12, 12): pts.append((x, 80 - int(9 * math.sin(x / 41) + 5 * math.sin(x / 17))))
    d.polygon(pts + [(W, 110), (0, 110)], fill=P['night2'])
    d.ellipse([70, 14, 88, 32], fill=P['cream']); d.ellipse([64, 11, 82, 29], fill=P['ink'])
    # the workshop: long hall with a saw-tooth roof
    rect(d, 104, 88, 332, 60, 'wall')
    for x in range(104, 436, 83):
        d.polygon([(x, 88), (x, 72), (x + 82, 87), (x + 82, 88)], fill=P['plum'])
        d.line([(x, 72), (x + 82, 87)], fill=P['plum2']); rect(d, x, 72, 2, 16, 'plum2')
    for y in range(92, 128, 6):
        for x in range(106 + (y // 6 % 2) * 7, 434, 14):
            if r.random() < .5: rect(d, x, y, 6, 2, 'brick')
    for sx in STATIONS:                              # lamp glow and station wall
        for k in range(17):
            for x in range(sx - 5 - k, sx + 6 + k):
                if (x + k) % 2 == 0 and k < 16: im.putpixel((x, 94 + k * 2), tuple(int(P['glow'][i:i+2], 16) for i in (1, 3, 5)))
        rect(d, sx, 88, 1, 4, 'steel'); rect(d, sx - 4, 91, 9, 2, 'brass'); rect(d, sx - 2, 93, 5, 1, 'hot')
    rect(d, 0, 144, W, 16, 'dark'); rect(d, 0, 144, W, 1, 'plum2')
    for x in range(0, W, 20): rect(d, x + (3 if x % 40 else 0), 151, 9, 1, 'plum')
    return im


def pipe(d, t):
    """Lessons travel from the dock back over the roof to the first station."""
    path = [(452, y) for y in range(126, 65, -1)] + [(x, 65) for x in range(451, 91, -1)] + [(91, y) for y in range(66, 121)]
    for x, y in path[::1]:
        horizontal = y == 65
        if horizontal: rect(d, x, 63, 1, 1, 'brass3'); rect(d, x, 64, 1, 3, 'brass'); rect(d, x, 67, 1, 1, 'brass2')
        else: rect(d, x - 2, y, 1, 1, 'brass3'); rect(d, x - 1, y, 3, 1, 'brass'); rect(d, x + 2, y, 1, 1, 'brass2')
    for x in (130, 210, 290, 370): rect(d, x, 62, 4, 7, 'brass2'); rect(d, x, 62, 4, 1, 'brass3')
    for x, y in ((450, 63), (89, 63)): rect(d, x - 2, y - 1, 8, 7, 'brass'); rect(d, x - 2, y - 1, 8, 1, 'brass3')
    n, gap = len(path), len(path) // 7
    for k in range(7):
        x, y = path[int(k * gap + t * gap) % n]
        rect(d, x - 1, y - 1, 3, 3, 'orange'); rect(d, x, y, 1, 1, 'cream')


def belt(d, shift):
    rect(d, 60, BELT, 384, 7, 'dark'); rect(d, 60, BELT, 384, 1, 'steel2'); rect(d, 60, BELT + 6, 384, 1, 'steel')
    for x in range(60 + shift % 40, 443, 40): rect(d, x, BELT + 2, 6, 2, 'steel')   # sparse, so it reads as motion rather than flicker
    for x in range(72, 440, 40): rect(d, x, BELT + 7, 3, 6, 'steel'); rect(d, x, BELT + 7, 1, 6, 'steel2')


def item(d, x, stage, y=BELT):
    x = int(x)
    if stage == 0:                                   # a ticket
        rect(d, x - 5, y - 12, 10, 12, 'paper'); rect(d, x - 3, y - 9, 6, 1, 'line'); rect(d, x - 3, y - 7, 6, 1, 'line'); rect(d, x - 3, y - 5, 4, 1, 'line'); rect(d, x + 2, y - 12, 3, 2, 'orange')
    elif stage == 1:                                 # a plan
        rect(d, x - 7, y - 10, 14, 10, 'blue2'); rect(d, x - 6, y - 9, 12, 8, 'blue'); d.rectangle([x - 4, y - 7, x, y - 4], outline=P['cream']); rect(d, x + 1, y - 5, 3, 1, 'cream')
    else:                                            # built, checked, approved
        rect(d, x - 7, y - 13, 14, 13, 'rust'); rect(d, x - 6, y - 12, 12, 11, 'ember'); rect(d, x - 5, y - 11, 10, 9, 'orange'); rect(d, x - 5, y - 11, 10, 1, 'hot')
        for dx, dy in ((-3, -8), (-4, -7), (-3, -6), (2, -8), (3, -7), (2, -6)): rect(d, x + dx, y + dy, 1, 1, 'cream')
        if stage >= 3: rect(d, x - 7, y - 13, 14, 1, 'green'); rect(d, x - 7, y - 1, 14, 1, 'green'); rect(d, x - 7, y - 13, 1, 13, 'green'); rect(d, x + 6, y - 13, 1, 13, 'green')
        if stage >= 4: badge(d, x + 6, y - 13)


def badge(d, x, y):
    rect(d, x - 4, y - 3, 9, 7, 'green2'); rect(d, x - 3, y - 4, 7, 9, 'green2')
    for dx, dy in ((-2, 0), (-1, 1), (0, 2), (1, 1), (2, 0), (3, -1), (-2, 1), (-1, 2), (0, 1), (1, 0), (2, -1)): rect(d, x + dx, y + dy, 1, 1, 'cream')


def smooth(u): u = max(0, min(1, u)); return u * u * (3 - 2 * u)


def eyes(d, x, y, blink, c, gap=5, h=3):
    for ex in (x, x + gap): rect(d, ex, y + (h // 2 if blink else 0), 2, 1 if blink else h, c)


def planner(d, x, y, blink):
    """Small and blue, with a beret and round glasses."""
    rect(d, x - 4, y - 1, 3, 2, 'sky2'); rect(d, x + 2, y - 1, 3, 2, 'sky2')
    rect(d, x - 5, y - 9, 11, 8, 'sky'); rect(d, x + 4, y - 9, 2, 8, 'sky2'); rect(d, x - 3, y - 7, 5, 4, 'cream'); rect(d, x - 2, y - 6, 3, 1, 'blue')
    rect(d, x - 7, y - 20, 15, 10, 'sky'); rect(d, x - 6, y - 21, 13, 12, 'sky'); rect(d, x + 6, y - 19, 2, 9, 'sky2'); rect(d, x - 6, y - 10, 13, 1, 'sky2')
    for gx in (x - 6, x + 1): rect(d, gx, y - 18, 6, 6, 'cream'); rect(d, gx + 1, y - 17, 4, 4, 'ink')
    rect(d, x, y - 16, 1, 1, 'cream'); eyes(d, x - 4, y - 16, blink, 'sky', 7, 2)
    rect(d, x - 8, y - 23, 14, 3, 'ember'); rect(d, x - 9, y - 22, 4, 3, 'ember'); rect(d, x - 5, y - 25, 9, 2, 'ember'); rect(d, x - 4, y - 25, 6, 1, 'orange'); rect(d, x - 1, y - 27, 1, 2, 'ember')


def builder(d, x, y, blink):
    """Wide and yellow, on tracks, under a hard hat."""
    rect(d, x - 10, y - 4, 20, 5, 'steel'); rect(d, x - 9, y - 3, 18, 3, 'ink')
    for k in range(4): rect(d, x - 8 + k * 5, y - 2, 2, 1, 'steel2')
    rect(d, x - 9, y - 15, 18, 11, 'sun'); rect(d, x + 7, y - 15, 2, 11, 'sun2'); rect(d, x - 9, y - 5, 18, 1, 'sun2')
    for k in range(4): rect(d, x - 7 + k * 4, y - 8, 2, 2, 'ink')
    rect(d, x - 7, y - 24, 14, 9, 'sun'); rect(d, x + 5, y - 24, 2, 9, 'sun2'); rect(d, x - 5, y - 21, 10, 5, 'ink'); eyes(d, x - 3, y - 20, blink, 'hot', 4)
    rect(d, x - 9, y - 26, 19, 2, 'ember'); rect(d, x - 6, y - 30, 13, 4, 'orange'); rect(d, x - 4, y - 31, 9, 1, 'orange'); rect(d, x - 1, y - 31, 3, 5, 'hot')


def verifier(d, x, y, blink):
    """Tall and green, on a tripod, with one big lens for an eye."""
    d.line([(x, y - 10), (x - 6, y)], fill=P['mint2'], width=2); d.line([(x, y - 10), (x + 6, y)], fill=P['mint2'], width=2); rect(d, x, y - 10, 2, 11, 'mint2')
    rect(d, x - 3, y - 19, 8, 10, 'mint'); rect(d, x + 3, y - 19, 2, 10, 'mint2'); rect(d, x - 1, y - 16, 3, 1, 'mint2'); rect(d, x - 1, y - 14, 3, 1, 'mint2')
    d.ellipse([x - 8, y - 36, x + 9, y - 19], fill=P['mint2']); d.ellipse([x - 8, y - 36, x + 8, y - 20], fill=P['mint'])
    d.ellipse([x - 5, y - 33, x + 6, y - 22], fill=P['ink'])
    if blink: rect(d, x - 3, y - 28, 8, 1, 'mint')
    else: d.ellipse([x - 3, y - 31, x + 4, y - 24], fill=P['cream']); rect(d, x + 1, y - 29, 3, 4, 'mint2'); rect(d, x - 1, y - 30, 2, 2, 'paper')


def reviewer(d, x, y, blink):
    """Pink, on one wheel, with a judge's wig and a bow tie."""
    d.ellipse([x - 4, y - 7, x + 4, y + 1], fill=P['steel']); d.ellipse([x - 2, y - 5, x + 2, y - 1], fill=P['ink']); rect(d, x, y - 3, 1, 1, 'steel2')
    d.polygon([(x - 4, y - 16), (x + 4, y - 16), (x + 7, y - 7), (x - 7, y - 7)], fill=P['rose']); d.line([(x + 5, y - 15), (x + 7, y - 7)], fill=P['rose2'], width=2)
    rect(d, x - 6, y - 28, 13, 12, 'rose'); rect(d, x - 5, y - 25, 11, 6, 'ink'); eyes(d, x - 3, y - 24, blink, 'cream', 5)
    rect(d, x - 3, y - 18, 7, 1, 'rose2')
    rect(d, x - 7, y - 32, 15, 5, 'cream'); rect(d, x - 5, y - 33, 11, 1, 'cream')
    for k in range(4):
        for cx in (x - 10, x + 7): rect(d, cx, y - 30 + k * 4, 4, 3, 'cream'); rect(d, cx, y - 28 + k * 4, 4, 1, 'line')
    for k in range(3): rect(d, x - 5 + k * 4, y - 30, 3, 1, 'line')
    rect(d, x - 4, y - 16, 3, 3, 'ember'); rect(d, x + 2, y - 16, 3, 3, 'ember'); rect(d, x - 1, y - 15, 3, 1, 'orange')


def arm(d, x0, y0, x1, y1, c): d.line([(x0, y0), (x1, y1)], fill=P[c], width=2)


def crew(d, f, w):
    """Four robots, each with its own build, tool and way of working. w runs 0 to 1 while they work."""
    y = 131; blink = [f % FRAMES in (9 + i * 14, 10 + i * 14) for i in range(4)]
    ready = smooth(w / .15) * smooth((1 - w) / .15)   # tools ease in and out
    sx = STATIONS[0]; planner(d, sx - 17, y, blink[0])  # writes one slow line after another
    tx, ty = round(sx - 5 + ready * (2 + 6 * (w * 2 % 1))), round(110 + ready * 5)
    arm(d, sx - 12, 124, tx, ty + 1, 'sky2'); d.line([(tx, ty), (tx + 5, ty - 8)], fill=P['hot'], width=2); rect(d, tx + 4, ty - 9, 3, 2, 'rose'); rect(d, tx, ty, 1, 2, 'cream')
    sx = STATIONS[1]; builder(d, sx - 19, y, blink[1])  # two unhurried hammer blows
    k = w * 2 % 1; lift = smooth(k / .5) if k < .5 else 1 - smooth((k - .5) / .2)
    ty = round(114 - 11 * lift) if w else 114; tx = sx - 5
    arm(d, sx - 11, 120, tx, ty, 'sun2'); rect(d, tx - 1, ty - 1, 3, 6, 'brass2'); rect(d, tx - 3, ty - 4, 10, 5, 'steel2'); rect(d, tx - 3, ty, 10, 1, 'steel')
    sx = STATIONS[2]; verifier(d, sx - 18, y, blink[2])  # one pass of the glass, there and back
    tx, ty = round(sx - 4 + ready * 6 * math.sin(w * 2 * math.pi)), round(108 + ready * 4)
    arm(d, sx - 14, 115, tx - 3, ty + 4, 'mint2'); d.ellipse([tx - 5, ty - 5, tx + 5, ty + 5], outline=P['brass3'], width=2); rect(d, tx - 2, ty - 2, 2, 1, 'cream')
    sx = STATIONS[3]; reviewer(d, sx - 19, y, blink[3])  # reads, then stamps once
    ty = round(101 + 11 * smooth((w - .3) / .2) * (1 - smooth((w - .62) / .25)))
    arm(d, sx - 13, 119, sx, ty - 1, 'rose2'); rect(d, sx - 1, ty - 5, 3, 5, 'brass'); rect(d, sx - 5, ty, 11, 4, 'green2'); rect(d, sx - 5, ty, 11, 1, 'green')


def gear(d, cx, cy, r, a, c='brass', c2='brass3'):
    for k in range(8):
        q = a + k * math.pi / 4; x, y = cx + r * math.cos(q), cy + r * math.sin(q); rect(d, round(x) - 1, round(y) - 1, 3, 3, c)
    d.ellipse([cx - r + 1, cy - r + 1, cx + r - 1, cy + r - 1], fill=P[c], outline=P[c2]); d.ellipse([cx - 2, cy - 2, cx + 2, cy + 2], fill=P['ink'])


def hero(d, f, t):
    """The factory's own mechanic, tuning the gear in its chest."""
    x, y, b = 42, 146, -(f // (FRAMES // 2))
    rect(d, x - 14, y - 3, 11, 5, 'shade2'); rect(d, x + 4, y - 3, 11, 5, 'shade2'); rect(d, x - 11, y - 8, 5, 6, 'steel'); rect(d, x + 7, y - 8, 5, 6, 'steel')
    y += b
    rect(d, x - 17, y - 34, 35, 27, 'shade'); rect(d, x - 16, y - 35, 31, 27, 'body'); rect(d, x - 16, y - 9, 33, 1, 'shade2')
    rect(d, x - 10, y - 29, 21, 18, 'ink'); gear(d, x, y - 20, 7, t * math.pi / 4)
    rect(d, x, y - 74, 2, 8, 'steel2'); rect(d, x - 2, y - 78, 6, 5, 'orange'); rect(d, x - 1, y - 77, 2, 2, 'hot')
    rect(d, x - 21, y - 58, 43, 14, 'shade2'); rect(d, x - 19, y - 66, 39, 28, 'shade'); rect(d, x - 18, y - 67, 35, 28, 'body'); rect(d, x - 16, y - 68, 31, 1, 'body')
    rect(d, x - 14, y - 61, 29, 17, 'ink'); rect(d, x - 14, y - 61, 29, 1, 'plum2')
    if f in (30, 31): rect(d, x - 8, y - 53, 6, 1, 'hot'); rect(d, x + 4, y - 53, 6, 1, 'hot')
    else:
        for ex in (x - 8, x + 4): rect(d, ex, y - 57, 6, 7, 'hot'); rect(d, ex + 3, y - 55, 2, 3, 'cream')
    rect(d, x - 2, y - 48, 6, 1, 'hot'); rect(d, x - 3, y - 49, 1, 1, 'hot'); rect(d, x + 4, y - 49, 1, 1, 'hot')
    flap = f // (FRAMES // 2)                                 # scarf
    rect(d, x - 17, y - 39, 35, 5, 'orange'); rect(d, x - 17, y - 35, 35, 1, 'ember'); rect(d, x - 23, y - 38 + flap, 8, 5, 'orange'); rect(d, x - 28, y - 35 + flap * 2, 8, 5, 'orange'); rect(d, x - 28, y - 31 + flap * 2, 8, 1, 'ember')
    rect(d, x - 21, y - 31, 5, 14, 'shade2'); rect(d, x - 22, y - 18, 7, 6, 'steel')
    q = -.5 + .35 * math.sin(t * 2 * math.pi)         # wrench arm
    hx, hy = x + 23, y - 20
    d.line([(x + 18, y - 30), (hx, hy)], fill=P['shade2'], width=5)
    ex, ey = x + 8, y - 20 + int(6 * math.sin(q + .5)); d.line([(hx + 3, hy + 2), (ex, ey)], fill=P['steel2'], width=3)
    rect(d, ex - 3, ey - 3, 3, 2, 'steel2'); rect(d, ex - 3, ey + 2, 3, 2, 'steel2'); rect(d, ex - 1, ey - 3, 2, 7, 'steel2'); rect(d, hx - 2, hy - 3, 7, 7, 'steel')


def lettering(text, size):
    for path in ('/System/Library/Fonts/Supplemental/Arial Rounded Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'):
        if Path(path).exists(): font = ImageFont.truetype(path, size); break
    half = Image.new('1', (260, 40), 0); d = ImageDraw.Draw(half); d.fontmode = '1'; d.text((2, 2), text, 1, font=font)
    half = half.crop(half.getbbox()); return half.resize((half.width * 2, half.height * 2), Image.NEAREST)


def title(im):
    mask = lettering('Software Factory', 20); x, y = 104 + (346 - mask.width) // 2, 13
    for off, c in ((5, 'rust'), (4, 'ember'), (3, 'ember'), (2, 'orange')): im.paste(P[c], (x, y + off), mask)
    im.paste(P['cream'], (x, y), mask)


def frame(f, base):
    im = base.copy(); d = ImageDraw.Draw(im); t = f / FRAMES; moving = f < MOVE
    r = random.Random(3)
    for k in range(46):
        x, y = r.randrange(W), r.randrange(2, 60)
        if not (60 < x < 92 and y < 36): rect(d, x, y, 1, 1, 'cream' if k % 4 == 0 else 'steel')
    pipe(d, t)
    w = 0 if moving else (f - MOVE) / (FRAMES - MOVE)
    shift = round(STEP * smooth(f / MOVE)); belt(d, shift); crew(d, f, w)
    for k in range(-1, 5):
        x = 142 + STEP * (k - 1) + shift
        # An item becomes the next thing half-way through its station's work.
        done = k + (1 if not moving and w > .5 else 0)
        if 62 < x < 446: item(d, x, max(0, min(4, done)))
    rect(d, 436, 104, 30, 42, 'plum'); rect(d, 436, 104, 30, 2, 'plum2'); rect(d, 440, 110, 22, 36, 'ink')  # shipping dock
    badge(d, 451, 124); rect(d, 84, 118, 15, 4, 'brass'); rect(d, 84, 118, 15, 1, 'brass3')
    hero(d, f, t); title(im)
    return im


def main():
    base = backdrop(); frames = [frame(f, base) for f in range(FRAMES)]
    big = [f.resize((W * SCALE, H * SCALE), Image.NEAREST) for f in frames]
    palette = big[MOVE + 8].quantize(96, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)

    def save(name, images, still):
        out = [f.quantize(palette=palette, dither=Image.Dither.NONE) for f in images]
        out[0].save(HERE / f'{name}.gif', save_all=True, append_images=out[1:], duration=MS, loop=0, optimize=True, disposal=1)
        images[still].save(HERE / f'{name}.png', optimize=True)
    save('banner', big, MOVE + 16)
    for i, (name, sx) in enumerate(zip(('plan', 'build', 'verify', 'review'), STATIONS)):   # a close-up of each station
        tiles = [f.crop((sx - 39, 90, sx + 39, 146)).resize((78 * 5, 56 * 5), Image.NEAREST) for f in frames]
        k = i * FRAMES // 4                                                                 # so the four never move in step
        save(name, tiles[k:] + tiles[:k], (MOVE + 16 - k) % FRAMES)


if __name__ == '__main__': main()
