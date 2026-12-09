import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import readline from "node:readline";

let serverSeq = 0;

/**
 * Thin JSON-RPC (newline-delimited) client for `codex app-server`.
 * One process can own many threads; notifications are routed per threadId.
 */
export class AppServer extends EventEmitter {
  constructor({ exe, cwd, logger, env = process.env, extraArgs = [] }) {
    super();
    this.id = ++serverSeq;
    this.exe = exe;
    this.cwd = cwd;
    this.logger = logger;
    this.env = env;
    this.extraArgs = extraArgs;
    this.pending = new Map();
    this.nextId = 1;
    this.busy = false;
    this.state = "new";
    this.lastUsed = 0;
    this.subscribers = new Map();
    this.rateLimits = null;
    this.account = null;
    this.notificationCount = 0;
    this.stderrTail = [];
    this.startedAt = 0;
  }

  async start() {
    const args = ["app-server", "--listen", "stdio://", ...this.extraArgs];
    this.proc = spawn(this.exe, args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.state = "starting";

    this.proc.on("error", (err) => {
      this.logger.error(`app-server#${this.id} spawn error`, err.message);
      this.emit("fatal", err);
    });
    this.proc.on("exit", (code, signal) => {
      this.state = "exited";
      this.logger.warn(`app-server#${this.id} exited`, { code, signal, tail: this.stderrTail.slice(-3) });
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`codex app-server exited (code=${code} signal=${signal})`));
      }
      this.pending.clear();
      this.emit("exit", { code, signal });
    });

    this.rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => this.#onLine(line));

    const errRl = readline.createInterface({ input: this.proc.stderr, crlfDelay: Infinity });
    errRl.on("line", (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > 80) this.stderrTail.shift();
      if (/ERROR|WARN/i.test(line) && !/rmcp::transport|mcpServer/i.test(line)) this.logger.debug(`app-server#${this.id} stderr`, line);
    });

    const init = await this.request(
      "initialize",
      {
        clientInfo: { name: "dot2api", version: "1.0.0", title: "dot2api reverse proxy" },
        capabilities: { experimentalApi: true },
      },
      { timeoutMs: 90000 },
    );
    this.#write({ jsonrpc: "2.0", method: "initialized" });
    this.state = "ready";
    this.startedAt = Date.now();
    this.userAgent = init?.userAgent ?? null;
    this.logger.info(`app-server#${this.id} ready`, { userAgent: this.userAgent });
    return this;
  }

  #onLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.logger.debug(`app-server#${this.id} non-json line`, line.slice(0, 200));
      return;
    }

    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new CodexRpcError(msg.error, entry.method));
      else entry.resolve(msg.result);
      return;
    }

    if (msg.method) {
      this.notificationCount++;
      const params = msg.params ?? {};
      if (msg.method === "account/rateLimits/updated") this.rateLimits = { ...params, receivedAt: Date.now() };
      if (msg.method === "account/updated") this.account = { ...params, receivedAt: Date.now() };
      const threadId = params.threadId;
      if (threadId) this.subscribers.get(threadId)?.forEach((fn) => safeCall(fn, msg));
      this.emit("notification", msg);
    }
  }

  #write(obj) {
    if (!this.proc?.stdin?.writable) throw new Error("codex app-server stdin is not writable");
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  request(method, params = {}, { timeoutMs = 120000, signal } = {}) {
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`codex app-server request timed out: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
    });
    if (signal) {
      if (signal.aborted) {
        promise.catch(() => {});
        throw new Error(`request aborted before send: ${method}`);
      }
      signal.addEventListener(
        "abort",
        () => {
          const entry = this.pending.get(id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(id);
            entry.reject(new Error(`aborted: ${method}`));
          }
        },
        { once: true },
      );
    }
    this.#write({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  subscribe(threadId, handler) {
    if (!this.subscribers.has(threadId)) this.subscribers.set(threadId, new Set());
    this.subscribers.get(threadId).add(handler);
    return () => this.unsubscribe(threadId, handler);
  }

  unsubscribe(threadId, handler) {
    this.subscribers.get(threadId)?.delete(handler);
    if (this.subscribers.get(threadId)?.size === 0) this.subscribers.delete(threadId);
  }

  async stop() {
    try {
      this.proc?.stdin?.end();
    } catch {
      /* ignore */
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          this.proc?.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolve();
      }, 1500);
      this.proc?.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        this.proc?.kill();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

export class CodexRpcError extends Error {
  constructor(error, method) {
    super(`${method}: ${error?.message ?? JSON.stringify(error)}`);
    this.name = "CodexRpcError";
    this.codexErrorInfo = error?.codexErrorInfo ?? null;
    this.rpc = error;
  }
}

function safeCall(fn, msg) {
  try {
    fn(msg);
  } catch (err) {
    // a broken subscriber must never kill the frame loop
  }
}

/** Small round-robin pool aware of readiness so bursts of requests share processes. */
export class CodexPool {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.servers = [];
    this.waiters = [];
    this.spawning = 0;
    this.closed = false;
    this.stats = { spawned: 0, reused: 0, queued: 0 };
  }

  async warmup() {
    const targets = [this.#spawn()];
    for (let i = 1; i < this.config.codex.poolSize; i++) targets.push(this.#spawn());
    const results = await Promise.allSettled(targets);
    for (const r of results) if (r.status === "rejected") this.logger.warn("warmup spawn failed", r.reason?.message);
  }

  async #spawn() {
    this.spawning++;
    try {
      const srv = new AppServer({
        exe: this.config.codex.exe,
        cwd: this.config.codex.cwd,
        logger: this.logger,
        extraArgs: this.config.codex.args ?? [],
      });
      await srv.start();
      srv.busy = true;
      srv.lastUsed = Date.now();
      this.servers.push(srv);
      this.stats.spawned++;
      srv.once("exit", () => {
        this.servers = this.servers.filter((s) => s !== srv);
        this.#drain();
      });
      return srv;
    } finally {
      this.spawning--;
      this.#drain();
    }
  }

  async acquire() {
    for (;;) {
      if (this.closed) throw new Error("codex pool is closed");
      const idle = this.servers
        .filter((s) => s.state === "ready" && !s.busy)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (idle) {
        idle.busy = true;
        idle.lastUsed = Date.now();
        this.stats.reused++;
        return idle;
      }
      if (this.servers.length + this.spawning < this.config.codex.maxPoolSize) {
        return await this.#spawn();
      }
      this.stats.queued++;
      await new Promise((resolve) => this.waiters.push(resolve));
    }
  }

  release(srv) {
    if (!srv) return;
    srv.busy = false;
    srv.lastUsed = Date.now();
    this.#drain();
  }

  #drain() {
    const next = this.waiters.shift();
    if (next) next();
  }

  get primary() {
    return this.servers.find((s) => s.state === "ready") ?? this.servers[0] ?? null;
  }

  status() {
    return {
      size: this.servers.length,
      ready: this.servers.filter((s) => s.state === "ready").length,
      busy: this.servers.filter((s) => s.busy).length,
      spawning: this.spawning,
      waiting: this.waiters.length,
      stats: this.stats,
      servers: this.servers.map((s) => ({
        id: s.id,
        state: s.state,
        busy: s.busy,
        uptimeMs: s.startedAt ? Date.now() - s.startedAt : 0,
        notifications: s.notificationCount,
        rateLimits: s.rateLimits?.rateLimits ?? null,
      })),
    };
  }

  async close() {
    this.closed = true;
    await Promise.allSettled(this.servers.map((s) => s.stop()));
    this.servers = [];
  }
}