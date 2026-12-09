import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/**
 * Codex Aeon (the real "dot"): the Codex Cloud App Server Backend.
 *
 *   https://codex-cloud-backend.chatgpt.com/grpc
 *   ThreadService/Prewarm -> Attach (application/x-ndjson) -> AddUserMessage
 *   DiscoveryService/ListModels for the catalog
 *
 * The vendored plugin (vendor/codex-aeon) already speaks that protocol, so dot2api
 * runs it as a supervised child process and puts its own gate/audit/dispatch layer
 * in front of it. No magpie, no Codex desktop app involved.
 */
export class AeonGateway {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.host = config.aeon?.host ?? "127.0.0.1";
    this.port = Number(config.aeon?.port ?? 14327);
    this.entry = path.resolve(config.root, config.aeon?.entry ?? "vendor/codex-aeon/server.mjs");
    this.statePath = path.resolve(config.root, config.aeon?.statePath ?? ".state/codex-aeon.json");
    this.child = null;
    this.starting = null;
  }

  get baseUrl() {
    return `http://${this.host}:${this.port}`;
  }

  async healthy() {
    try {
      const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(2500) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async start() {
    if (await this.healthy()) return this;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const out = fs.openSync(path.join(this.config.root, "logs", "aeon.out.log"), "a");
      const err = fs.openSync(path.join(this.config.root, "logs", "aeon.err.log"), "a");
      this.child = spawn(process.execPath, [this.entry], {
        cwd: path.dirname(this.entry),
        env: {
          ...process.env,
          CODEX_AEON_PORT: String(this.port),
          CODEX_AEON_HOST: this.host,
          CODEX_AEON_STATE_PATH: this.statePath,
        },
        stdio: ["ignore", out, err],
        windowsHide: true,
      });
      this.child.on("exit", (code, signal) => {
        this.logger.warn("aeon gateway exited", { code, signal });
        this.child = null;
      });
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (await this.healthy()) {
          this.logger.info("aeon gateway ready", { baseUrl: this.baseUrl, statePath: this.statePath });
          return this;
        }
      }
      throw new Error(`aeon gateway failed to start (${this.entry})`);
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async stop() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 800));
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }

  async getJson(pathname) {
    const res = await fetch(`${this.baseUrl}${pathname}`, { signal: AbortSignal.timeout(30000) });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, body };
  }

  /** Non-streaming POST used by the gate probe, selftest and dispatch. */
  async postJson(pathname, payload, { timeoutMs = 300000 } = {}) {
    const res = await fetch(`${this.baseUrl}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, stream: false }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { raw: text.slice(0, 500) };
    }
    return { status: res.status, body };
  }

  async models() {
    const res = await this.getJson("/v1/models");
    return Array.isArray(res.body?.data) ? res.body.data : [];
  }

  /** The gate probe: ask the dot backend one tiny question and read back body.model. */
  async probeModel(model) {
    const started = Date.now();
    try {
      const res = await this.postJson("/v1/responses", { model, input: "Reply with exactly: OK" }, { timeoutMs: 60000 });
      const text = res.body?.output_text ?? "";
      return {
        ok: res.status === 200 && !res.body?.error,
        status: res.status,
        reported: res.body?.model ?? null,
        text,
        error: res.body?.error?.message ?? null,
        latencyMs: Date.now() - started,
        method: "aeon-probe",
      };
    } catch (err) {
      return { ok: false, status: 0, reported: null, text: "", error: err.message, latencyMs: Date.now() - started, method: "aeon-probe" };
    }
  }

  /** POST JSON to the gateway and stream its response straight back. */
  proxyJson(res, pathname, payload, extraHeaders = {}) {
    return new Promise((resolve) => {
      const data = Buffer.from(JSON.stringify(payload));
      const headers = {
        "content-type": "application/json",
        "content-length": String(data.length),
        accept: "text/event-stream, application/json",
        ...extraHeaders,
      };
      const up = http.request({ host: this.host, port: this.port, path: pathname, method: "POST", headers }, (r) => {
        const outHeaders = { ...r.headers };
        for (const [k, v] of Object.entries(extraHeaders ?? {})) outHeaders[k] = v;
        res.writeHead(r.statusCode ?? 502, outHeaders);
        r.pipe(res);
        r.on("end", () => resolve());
      });
      up.on("error", (err) => {
        this.logger.error("aeon proxy error", { pathname, error: err.message });
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: `aeon gateway error: ${err.message}`, type: "upstream_error" } }));
        } else {
          res.end();
        }
        resolve();
      });
      up.end(data);
    });
  }

  /** Streams an upstream request straight through to the caller. */
  proxy(req, res, pathname) {
    return new Promise((resolve) => {
      const target = new URL(`${this.baseUrl}${pathname}`);
      const headers = { ...req.headers, host: `${this.host}:${this.port}` };
      delete headers["content-length"];
      const upstream = http.request(
        { host: this.host, port: this.port, path: `${target.pathname}${target.search}`, method: req.method, headers },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
          up.on("end", () => resolve());
        },
      );
      upstream.on("error", (err) => {
        this.logger.error("aeon proxy error", { pathname, error: err.message });
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: `aeon gateway error: ${err.message}`, type: "upstream_error" } }));
        } else {
          res.end();
        }
        resolve();
      });
      req.on("aborted", () => upstream.destroy());
      req.pipe(upstream);
    });
  }
}