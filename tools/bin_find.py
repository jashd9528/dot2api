import sys, re
data = open(sys.argv[1], "rb").read()
text = "".join(chr(c) if 32 <= c < 127 or c in (10, 13, 9) else "." for c in data)
for kw in sys.argv[2:]:
    hits = [m.start() for m in re.finditer(re.escape(kw), text)]
    print(f"=== {kw}  total={len(hits)}")
    for s0 in hits[:3]:
        s = max(0, s0 - 140); e = min(len(text), s0 + 200)
        print("..." + text[s:e].replace("\n", " ") + "...")
