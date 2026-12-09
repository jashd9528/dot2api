#!/usr/bin/env node
/**
 * Availability probe: runs one tiny Codex turn per `provider/model` pair and
 * records whether the route actually answers (and what model the server reports).
 * Results are cached to .state/route-verified.json and reused by the catalog.
 *
 *   node tools/probe_models.mjs magpie:auto/gpt-6-sol magpie:auto/gpt-6-luna ...
 *   node tools/probe_models.mjs --file pairs.json --concurrency 2
 */
import fs from "node:fs";
import path from "node:path";
import { AppServer } from "../src/codex.js";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/log.js";

const config = loadConfig();
const logger = new Logger({ level: "warn" });
const args = process.argv.slice(2);
let pairs = args.filter((a) => a.includes(":") && !a.startsWith("--"));
const concurrency = Number((args.find((a) => a.startsWith("--concurrency=")) ?? "--concurrency=2").split("=")[1]);
const fileArg = args.find((a) => a.startsWith("--file="))?.split("=")[1];
if (fileArg) pairs = JSON.parse(fs.readFileSync(fileArg, "utf8"));

if (!pairs.length) {
  console.error("usage: node tools/probe_models.mjs [--concurrency=2] provider/model[,provider/model...]");
  process.exit(2);
}

const cacheFile = path.join(config.root, ".state", "route-verified.json");
fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, "utf8")) : {};

async function probeOne(pair) {
  const [provider, model] = pair.split(":");
  const started = Date.now();
  const server = new AppServer({ exe: config.codex.exe, cwd: config.codex.cwd, logger, extraArgs: config.codex.args ?? [] });
  try {
    await server.start();
    const threadRes = await server.request(
      "thread/start",
      {
        model,
        modelProvider: provider,
        cwd: config.codex.cwd,
        sandbox: "read-only",
        approvalPolicy: "never",
        ephemeral: true,
        baseInstructions: "Answer in one short line.",
        config: config.codex.threadConfig,
      },
      { timeoutMs: 60000 },
    );
    const threadId = threadRes.thread.id;
    let text = "";
    let error = null;
    let status = null;
    let done = false;
    const off = server.subscribe(threadId, (msg) => {
      const { method, params = {} } = msg;
      if (method === "item/agentMessage/delta") text += params.delta ?? "";
      if (method === "error" && params.willRetry === false) {
        error = params.error?.message ?? "error";
        done = true;
      }
      if (method === "turn/completed") {
        status = params.turn?.status ?? "completed";
        if (params.turn?.error) error = params.turn.error.message ?? JSON.stringify(params.turn.error);
        done = true;
      }
    });
    await server.request("turn/start", { threadId, input: [{ type: "text", text: "Reply with exactly: OK", text_elements: [] }], effort: "low" }, { timeoutMs: 60000 }).catch((err) => {
      error = err.message;
      done = true;
    });
    const deadline = Date.now() + 90000;
    while (!done && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    off();
    const ok = !error && /OK/.test(text);
    return {
      pair,
      provider,
      model,
      ok,
      status: status ?? (error ? "error" : "timeout"),
      error: error ? String(error).slice(0, 800) : null,
      nearest: (String(error ?? "").match(/nearest now:\s*([^)]+)/i)?.[1] ?? "").split(",").map((x) => x.trim()).filter((x) => x.includes("/")),
      text: text.trim().slice(0, 40),
      recordedModel: threadRes.model ?? null,
      ms: Date.now() - started,
    };
  } catch (err) {
    return { pair, provider, model, ok: false, status: "crash", error: err.message, text: "", ms: Date.now() - started };
  } finally {
    await server.stop().catch(() => {});
  }
}

const queue = [...pairs];
const results = [];
async function worker() {
  while (queue.length) {
    const pair = queue.shift();
    const res = await probeOne(pair);
    results.push(res);
    cache[`${res.provider}/${res.model}`] = { ok: res.ok, status: res.status, error: res.error, nearest: res.nearest ?? [], checkedAt: Date.now(), ms: res.ms };
    fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
    console.log(JSON.stringify(res));
  }
}
await Promise.all(Array.from({ length: Math.min(concurrency, pairs.length) }, worker));

console.table(results.map(({ pair, ok, status, ms, error }) => ({ pair, ok, status, ms, error: error ? error.slice(0, 60) : "" })));
console.log(`cached -> ${cacheFile}`);