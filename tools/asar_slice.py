import sys, re
data = open(sys.argv[1], "rb").read()
start = int(sys.argv[2]); end = int(sys.argv[3])
chunk = data[start:end]
text = "".join(chr(c) if 32 <= c < 127 or c in (10, 13, 9) else "." for c in chunk)
for kw in ["/threads", "/thread", "rpc", "method", "ThreadService", "attach", "Attach", "AddUserMessage", "baseUrl", "fetch(", "headers", "authorization", "Bearer"]:
    for m in re.finditer(re.escape(kw), text):
        s = max(0, m.start() - 100); e = min(len(text), m.end() + 140)
        print(f"[{kw}] ...{text[s:e]}...")
        break
