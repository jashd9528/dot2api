import sys, re
data = open(sys.argv[1], "rb").read()
text = "".join(chr(c) if 32 <= c < 127 or c in (10, 13, 9) else "." for c in data)
for kw in sys.argv[2:]:
    print("=== " + kw)
    n = 0
    for m in re.finditer(re.escape(kw), text):
        s = max(0, m.start() - 160); e = min(len(text), m.end() + 240)
        print("..." + text[s:e] + "...")
        n += 1
        if n >= 4: break
    print("total:", len(re.findall(re.escape(kw), text)))
