import json, os, queue, subprocess, sys, threading, time

CODEX = os.path.expandvars(r"%LOCALAPPDATA%\OpenAI\Codex\bin\45e749ac65b97f3a\codex.exe")
MODEL = sys.argv[1] if len(sys.argv) > 1 else "gpt-6.2-astra"
EFFORT = sys.argv[2] if len(sys.argv) > 2 else ""
PROMPT = sys.argv[3] if len(sys.argv) > 3 else "Reply with exactly: DOT-OK"
STEP_TIMEOUT = float(os.environ.get("STEP_TIMEOUT", "150"))
TURN_TIMEOUT = float(os.environ.get("TURN_TIMEOUT", "180"))
LIST_MODELS = os.environ.get("LIST_MODELS", "1") == "1"

EXTRA = os.environ.get("CODEX_ARGS", "").split()
proc = subprocess.Popen(
    [CODEX, *EXTRA, "app-server", "--listen", "stdio://"],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    text=True, encoding="utf-8", errors="replace", bufsize=1,
)

lines = queue.Queue()
def pump(stream, tag):
    for line in stream:
        lines.put((tag, line.rstrip("\n")))
    lines.put((tag, None))
threading.Thread(target=pump, args=(proc.stdout, "out"), daemon=True).start()
threading.Thread(target=pump, args=(proc.stderr, "err"), daemon=True).start()

pending = {}
def send(obj):
    proc.stdin.write(json.dumps(obj) + "\n")
    proc.stdin.flush()

def call(method, params, rid=None, timeout=STEP_TIMEOUT):
    rid = rid or method
    send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            tag, line = lines.get(timeout=1.0)
        except queue.Empty:
            continue
        if line is None:
            print(f"[{tag}] <eof>")
            break
        if tag == "err":
            print("[stderr]", line[:400])
            continue
        try:
            msg = json.loads(line)
        except Exception:
            print("[raw]", line[:300]); continue
        if msg.get("id") == rid and ("result" in msg or "error" in msg):
            return msg
        pending.setdefault("notifications", []).append(msg)
        print("[notify]", msg.get("method"), json.dumps(msg.get("params"))[:220])
    return None

try:
    r = call("initialize", {"clientInfo": {"name": "dot2api-probe", "version": "0.1.0", "title": "dot2api probe"},
                            "capabilities": {"experimentalApi": True}})
    print("initialize ->", json.dumps(r)[:600])
    send({"jsonrpc": "2.0", "method": "initialized"})

    r = call("modelProvider/list", {})
    print("providers ->", json.dumps(r)[:1200])

    if LIST_MODELS:
        r = call("model/list", {})
        data = (r or {}).get("result", {}).get("data", [])
        print(f"models: {len(data)}")
        for m in data:
            efforts = [e.get("effort") if isinstance(e, dict) else e for e in m.get("supportedReasoningEfforts", [])]
            print(f"  {m.get('model')!r} id={m.get('id')!r} disp={m.get('displayName')!r} default={m.get('defaultReasoningEffort')!r} efforts={efforts}")

    start_params = {"model": MODEL, "cwd": os.path.join(os.path.expanduser("~"), "Desktop", "dot2api"),
                    "approvalPolicy": "never", "sandbox": "read-only", "ephemeral": True}
    provider = os.environ.get("MODEL_PROVIDER")
    if provider:
        start_params["modelProvider"] = provider
    base_instructions = os.environ.get("BASE_INSTRUCTIONS")
    if base_instructions:
        start_params["baseInstructions"] = base_instructions
    thread_config = os.environ.get("THREAD_CONFIG")
    if thread_config:
        start_params["config"] = json.loads(thread_config)
    r = call("thread/start", start_params)
    res = (r or {}).get("result") or {}
    thread_id = (res.get("thread") or {}).get("id")
    print("thread/start ->", json.dumps(r)[:800])
    print("threadId:", thread_id, "model:", res.get("model"), "provider:", res.get("modelProvider"), "effort:", res.get("reasoningEffort"))

    params = {"threadId": thread_id, "input": [{"type": "text", "text": PROMPT, "text_elements": []}]}
    if EFFORT:
        params["effort"] = EFFORT
    r = call("turn/start", params)
    print("turn/start ->", json.dumps(r)[:400])

    deadline = time.time() + TURN_TIMEOUT
    done = False
    while time.time() < deadline and not done:
        try:
            tag, line = lines.get(timeout=1.0)
        except queue.Empty:
            continue
        if line is None:
            break
        if tag == "err":
            print("[stderr]", line[:400]); continue
        try:
            msg = json.loads(line)
        except Exception:
            print("[raw]", line[:300]); continue
        method = msg.get("method", "?")
        p = msg.get("params") or {}
        print("[evt]", method, json.dumps(p)[:300])
        if method in ("turn/completed", "error"):
            done = True
finally:
    try:
        proc.terminate()
    except Exception:
        pass
    time.sleep(0.3)
    try:
        proc.kill()
    except Exception:
        pass