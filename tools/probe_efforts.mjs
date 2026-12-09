#!/usr/bin/env node
/**
 * Empirically checks which reasoning-effort strings the codex backend accepts
 * for a given model/provider, and what the server records for each.
 *
 *   node tools/probe_efforts.mjs <model> <provider> [effort,effort,...]
 */
import { AppServer } from "../src/codex.js";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/log.js";

const config = loadConfig();
const logger = new Logger({ level: "warn" });
const model = process.argv[2] || "gpt-6.2-astra";
const provider = process.argv[3] || config.defaults.provider;
const efforts = (process.argv[4] || "minimal,low,medium,high,xhigh,max,ultra").split(",");

const server = new AppServer({ exe: config.codex.exe, cwd: config.codex.cwd, logger, extraArgs: config.codex.args ?? [] });
await server.start();

const rows = [];
for (const effort of efforts) {
  const started = Date.now();
  const threadRes = await server.request("thread/start", {
    model,
    modelProvider: provider,
    cwd: config.codex.cwd,
    sandbox: "read-only",
    approvalPolicy: "never",
    ephemeral: true,
    baseInstructions: "Answer in one short line.",
    config: config.codex.threadConfig,
  });
  const threadId = threadRes.thread.id;

  let text = "";
  let error = null;
  let finished = null;
  const handler = (msg) => {
    const { method, params = {} } = msg;
    if (method === "item/agentMessage/delta") text += params.delta ?? "";
    if (method === "error" && params.willRetry === false) error = params.error?.message ?? "error";
    if (method === "turn/completed") finished = params.turn?.status ?? "completed";
  };
  const off = server.subscribe(threadId, handler);

  const settle = new Promise((resolve) => {
    const timer = setTimeout(resolve, 120000);
    const wait = setInterval(() => {
      if (finished || error) {
        clearInterval(wait);
        clearTimeout(timer);
        resolve();
      }
    }, 200);
  });

  const turnRes = await server.request("turn/start", {
    threadId,
    input: [{ type: "text", text: "Reply with exactly: OK", text_elements: [] }],
    effort,
  }).catch((err) => {
    error = err.message;
    return null;
  });
  await settle;
  off();

  let recorded = null;
  try {
    const read = await server.request("thread/read", { threadId, includeTurns: false }, { timeoutMs: 8000 });
    recorded = read?.thread?.reasoningEffort ?? null;
  } catch {
    /* ignore */
  }

  rows.push({
    requested: effort,
    recorded,
    status: error ? "error" : finished ?? "unknown",
    error: error ? String(error).slice(0, 120) : null,
    text: text.trim().slice(0, 40),
    ms: Date.now() - started,
    turn: turnRes?.turn?.id ?? null,
  });
  console.log(JSON.stringify(rows.at(-1)));
}

console.log("\nsummary:");
console.table(rows.map(({ requested, recorded, status, ms }) => ({ requested, recorded, status, ms })));
await server.stop();