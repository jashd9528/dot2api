import sys
path = sys.argv[1]
pats = [p.encode() for p in sys.argv[2:]]
data = open(path, "rb").read()
print("size", len(data))
for pat in pats:
    idx = 0; hits = 0
    print("=== pattern:", pat.decode("utf-8", "replace"))
    while True:
        i = data.find(pat, idx)
        if i < 0: break
        hits += 1
        if hits <= 10:
            s = max(0, i - 120); e = min(len(data), i + 160)
            chunk = data[s:e]
            print(f"  @{i}: " + bytes(c if 32 <= c < 127 else 46 for c in chunk).decode())
        idx = i + 1
    print("  total hits:", hits)
