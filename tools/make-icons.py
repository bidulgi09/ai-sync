# 홈 화면 앱 아이콘 PNG를 만든다(Pillow 필요): python3 tools/make-icons.py <출력폴더>
# 만든 뒤 server/icons.mjs의 base64를 바꾼다.
import sys, math
from PIL import Image, ImageDraw
out = sys.argv[1]
def icon(n):
    S = n*4
    im = Image.new("RGB", (S,S), (45,91,227))
    d = ImageDraw.Draw(im)
    c = S/2; r = S*0.26; w = int(S*0.075)
    box = [c-r, c-r, c+r, c+r]
    d.arc(box, 200, 340, fill="white", width=w)
    d.arc(box, 20, 160, fill="white", width=w)
    def head(angle_deg, direction):
        a = math.radians(angle_deg)
        px, py = c + r*math.cos(a), c + r*math.sin(a)
        t = a + direction*math.pi/2  # tangent
        L = S*0.11
        tip = (px + L*0.6*math.cos(t), py + L*0.6*math.sin(t))
        nx, ny = math.cos(a), math.sin(a)
        b1 = (px - L*0.5*math.cos(t) + L*0.55*nx, py - L*0.5*math.sin(t) + L*0.55*ny)
        b2 = (px - L*0.5*math.cos(t) - L*0.55*nx, py - L*0.5*math.sin(t) - L*0.55*ny)
        d.polygon([tip,b1,b2], fill="white")
    head(340, 1); head(160, 1)
    im = im.resize((n,n), Image.LANCZOS).quantize(colors=32)
    im.save(f"{out}/icon-{n}.png", optimize=True)
for n in (180,192,512): icon(n)
