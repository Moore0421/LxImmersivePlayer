from PIL import Image, ImageDraw, ImageFilter

S = 768
CX = CY = S // 2

img = Image.new("RGBA", (S, S), (0, 0, 0, 0))

# Diagonal gradient: pink -> violet -> teal
grad = Image.new("RGBA", (S, S))
gd = ImageDraw.Draw(grad)
c1 = (255, 107, 157)
c2 = (139, 92, 246)
c3 = (56, 232, 208)
for y in range(S):
    for x in range(S):
        t = (x + y) / (2 * (S - 1))
        if t < 0.5:
            u = t / 0.5
            a, b = c1, c2
        else:
            u = (t - 0.5) / 0.5
            a, b = c2, c3
        gd.point((x, y), (
            int(a[0] + (b[0] - a[0]) * u),
            int(a[1] + (b[1] - a[1]) * u),
            int(a[2] + (b[2] - a[2]) * u),
            255,
        ))

# Rounded-square mask
mask = Image.new("L", (S, S), 0)
md = ImageDraw.Draw(mask)
md.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=255)
img.paste(grad, (0, 0), mask)

# Soft shadow behind the record
shadow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
sd = ImageDraw.Draw(shadow)
sd.ellipse([
    CX - 336, CY - 318, CX + 336, CY + 354
], fill=(0, 0, 0, 108))
shadow = shadow.filter(ImageFilter.GaussianBlur(26))
img.alpha_composite(shadow)

d = ImageDraw.Draw(img)

# White record sleeve
r = 330
d.ellipse([CX - r, CY - r, CX + r, CY + r], fill=(248, 247, 252, 255))

# Dark vinyl
r2 = 300
d.ellipse([CX - r2, CY - r2, CX + r2, CY + r2], fill=(18, 16, 26, 255))

# Grooves
for rr in range(132, 292, 17):
    d.ellipse([CX - rr, CY - rr, CX + rr, CY + rr], outline=(255, 255, 255, 18), width=3)

# Center label
lr = 112
d.ellipse([CX - lr, CY - lr, CX + lr, CY + lr], fill=(255, 107, 157, 255))
d.ellipse([CX - lr + 13, CY - lr + 13, CX + lr - 13, CY + lr - 13], outline=(255, 255, 255, 54), width=5)

# Center hole
hr = 21
d.ellipse([CX - hr, CY - hr, CX + hr, CY + hr], fill=(18, 16, 26, 255))

# Vinyl highlight
d.arc([CX - r2, CY - r2, CX + r2, CY + r2], start=198, end=320, fill=(255, 255, 255, 110), width=9)

# Top glass highlight on the rounded square
shine = Image.new("RGBA", (S, S), (0, 0, 0, 0))
shd = ImageDraw.Draw(shine)
shd.ellipse([-S * 0.2, -S * 0.55, S * 1.2, S * 0.4], fill=(255, 255, 255, 22))
shine.putalpha(Image.composite(shine.getchannel("A"), Image.new("L", (S, S), 0), mask))
img.alpha_composite(shine)

img = img.resize((256, 256), Image.LANCZOS)
img.save("build/icon.png")
img.save(
    "build/icon.ico",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)
print("icon written")
