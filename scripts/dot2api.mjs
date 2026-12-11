#!/usr/bin/env node
/**
 * Node >= 22; one detached native-ASB server, controlled only by its runtime identity.
 * The server owns .state/runtime.json and .state/server.pid. This CLI never writes
 * or removes either file, never scans processes, and never sends process signals.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stateDir = path.join(root, ".state");
const statePath = path.join(stateDir, "runtime.json");
const legacyPidPath = path.join(stateDir, "server.pid");
const lockPath = path.join(stateDir, "manager.lock");
const logsDir = path.join(root, "logs");
const serverPath = path.join(root, "src", "server.js");
const command = process.argv[2] || "status";
const args = process.argv.slice(3);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const identityFields = ["pid", "instanceId", "controlToken", "host", "port", "startedAt"];
let config;
let configuredEndpoint;

class CliError extends Error {
  constructor(message, code = 1) { super(message); this.exitCode = code; }
}

// Never interpolate credentials or complete server/configuration objects in diagnostics.
function display(value) {
  return String(value ?? "-").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 400);
}
function isObject(value) { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function isPid(value) { return Number.isSafeInteger(value) && value > 0; }
function isToken(value) { return typeof value === "string" && /^[\x21-\x7e]{1,8192}$/.test(value); }
function isInstanceId(value) { return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,256}$/.test(value); }

function endpoint(host, port) {
  if (typeof host !== "string" || !host || host.length > 253 || /[\s/@?#\\]/.test(host)) {
    throw new CliError("Invalid bind host in configuration/runtime; the record was left untouched.");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError("Port must be an integer from 1 to 65535.");
  const raw = (host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host).toLowerCase();
  if (!net.isIP(raw) && !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(raw)) throw new CliError("Invalid bind host.");
  const localControl = ["localhost", "127.0.0.1", "::1", "0.0.0.0", "::"].includes(raw);
  if (!localControl) throw new CliError("Local management requires a loopback bind, or 0.0.0.0 / :: with loopback access. A non-loopback-only bind is not managed; no control token was sent.");
  // Wildcard listen addresses are not browser/control destinations.
  const connectHost = raw === "0.0.0.0" ? "127.0.0.1" : raw === "::" ? "::1" : raw;
  const authority = net.isIP(connectHost) === 6 ? `[${connectHost}]` : connectHost;
  const base = new URL(`http://${authority}:${port}`).origin;
  return { base, host: connectHost, port };
}

function readRuntime() {
  try {
    const stat = fs.lstatSync(statePath);
    if (!stat.isFile() || stat.size > 65536) return { kind: "invalid", reason: "not a regular, bounded runtime file" };
    const value = JSON.parse(fs.readFileSync(statePath, "utf8").replace(/^\uFEFF/, ""));
    if (!isObject(value) || !isPid(value.pid) || !isInstanceId(value.instanceId) || !isToken(value.controlToken)) {
      return { kind: "invalid", reason: "missing/invalid pid, instanceId or controlToken (legacy records are not adopted)" };
    }
    if (!(typeof value.startedAt === "string" && Number.isFinite(Date.parse(value.startedAt)))) {
      return { kind: "invalid", reason: "missing/invalid startedAt" };
    }
    const address = endpoint(value.host, value.port);
    return { kind: "valid", record: Object.fromEntries(identityFields.map((key) => [key, value[key]])), endpoint: address };
  } catch (error) {
    if (error.code === "ENOENT") return { kind: "missing" };
    return { kind: "invalid", reason: error instanceof SyntaxError ? "invalid JSON" : "unreadable or invalid runtime metadata" };
  }
}

function sameRecord(left, right) { return identityFields.every((key) => left?.[key] === right?.[key]); }
function assertUnchanged(record) {
  const current = readRuntime();
  if (current.kind !== "valid" || !sameRecord(record, current.record)) {
    throw new CliError("Runtime identity changed during the command. No further action was taken; all runtime records were left untouched.");
  }
}
function invalidRuntimeError(state) {
  return new CliError(`Runtime record is not manageable: ${state.reason}. Preserved ${statePath}; inspect/migrate it explicitly.`);
}
function legacyDiagnostic() {
  try {
    const stat = fs.lstatSync(legacyPidPath);
    if (!stat.isFile() || stat.size > 128) return;
    const value = fs.readFileSync(legacyPidPath, "utf8").trim();
    console.log(`INFO  legacy server.pid${/^\d{1,16}$/.test(value) ? `=${value}` : " is present"}; diagnostic only, never used for process control.`);
  } catch { /* Optional legacy diagnostic; no process lookup or deletion. */ }
}

async function request(address, pathname, { timeoutMs = 5000, headers = {}, method = "GET", body } = {}) {
  const response = await fetch(address.base + pathname, {
    method, headers: { accept: "application/json", ...headers }, body,
    redirect: "error", signal: AbortSignal.timeout(timeoutMs),
  });
  // Bound even an unexpected listener's response. Never echo its raw body.
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > 2 * 1024 * 1024) throw new CliError("HTTP response exceeded the CLI metadata limit.");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  let payload;
  try { payload = JSON.parse(text); } catch { payload = null; }
  return { status: response.status, body: payload };
}
async function health(address, timeoutMs = 1500) {
  try { return await request(address, "/health", { timeoutMs }); }
  catch { return null; }
}
function matchesHealth(response, record) {
  return response?.status === 200 && response.body?.ok === true && response.body.service === "dot2api"
    && response.body.pid === record.pid && response.body.instanceId === record.instanceId;
}
function conflict(address, context = "") {
  return new CliError(`Port occupied or instance identity mismatch at ${address.base}${context ? ` (${context})` : ""}. Existing services/records were left untouched; no process was signalled.`);
}

async function verifiedRuntime(expectedRecord = null) {
  const state = readRuntime();
  if (state.kind === "invalid") throw invalidRuntimeError(state);
  if (state.kind === "missing") throw new CliError(`No managed runtime record at ${statePath}. Start this instance first; existing listeners are not adopted.`);
  if (expectedRecord && !sameRecord(expectedRecord, state.record)) throw new CliError("Runtime changed before identity verification; no action was taken against the replacement instance.");
  const response = await health(state.endpoint);
  if (!response) throw new CliError(`Recorded instance is not reachable at ${state.endpoint.base}; it may have exited. Runtime preserved; no process was signalled.`);
  if (!matchesHealth(response, state.record)) throw conflict(state.endpoint, "service/pid/instanceId do not match runtime.json");
  assertUnchanged(state.record);
  return { ...state, health: response.body };
}

// Serialise start/stop/restart in this workspace, including different configured ports.
// An abandoned lock is never reclaimed based on a potentially reused PID.
async function withManagerLock(operation) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const owner = randomUUID();
  let fd;
  try { fd = fs.openSync(lockPath, "wx", 0o600); }
  catch (error) {
    if (error.code === "EEXIST") throw new CliError(`Another manager owns ${lockPath}. Wait for that command; after a crashed manager, inspect and remove only this lock explicitly. No runtime was modified.`);
    throw new CliError(`Opening the manager lock failed (${error.code || "I/O error"}).`);
  }
  try { fs.writeFileSync(fd, JSON.stringify({ owner, pid: process.pid, command, createdAt: new Date().toISOString() })); }
  catch (error) { fs.closeSync(fd); fs.rmSync(lockPath, { force: true }); throw error; }
  fs.closeSync(fd);
  const release = () => {
    try {
      const stat = fs.lstatSync(lockPath);
      if (stat.isFile() && stat.size < 4096 && JSON.parse(fs.readFileSync(lockPath, "utf8")).owner === owner) fs.unlinkSync(lockPath);
    } catch { /* Never remove a changed lock or a runtime record. */ }
  };
  const interrupted = () => { release(); process.exit(130); };
  const terminated = () => { release(); process.exit(143); };
  process.once("exit", release);
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", terminated);
  try { return await operation(); }
  finally {
    release();
    process.off("exit", release);
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", terminated);
  }
}

function controlOptions(defaultSeconds) {
  const options = { open: false, waitMs: defaultSeconds * 1000 };
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--open" && command !== "stop") options.open = true;
    else if (args[index] === "--wait-seconds") {
      const raw = args[++index];
      if (!/^\d+$/.test(raw ?? "") || Number(raw) < 1 || Number(raw) > 600) throw new CliError("--wait-seconds requires an integer from 1 to 600.", 2);
      options.waitMs = Number(raw) * 1000;
    } else throw new CliError(`Unknown ${command} option: ${display(args[index])}`, 2);
  }
  return options;
}

function tcpAvailability(address) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: address.host, port: address.port });
    let finished = false;
    const done = (result) => { if (!finished) { finished = true; socket.destroy(); resolve(result); } };
    socket.once("connect", () => done("occupied"));
    socket.once("error", (error) => done(error.code === "ECONNREFUSED" ? "free" : "uncertain"));
    socket.setTimeout(1500, () => done("uncertain"));
  });
}

async function managementSession(state) {
  assertUnchanged(state.record);
  let response;
  try { response = await request(state.endpoint, "/api/system", { headers: { Origin: state.endpoint.base } }); }
  catch { throw new CliError("Local management metadata is not reachable; no credentials were requested."); }
  if (response.status !== 200 || !isToken(response.body?.csrfToken)) throw new CliError(`Local management metadata failed (HTTP ${response.status}); a loopback-accessible bind is required.`);
  if (response.body.pid !== state.record.pid || response.body.instanceId !== state.record.instanceId) throw conflict(state.endpoint, "management identity changed");
  assertUnchanged(state.record);
  return { ...state, csrfToken: response.body.csrfToken, apiKeyRequired: response.body.authRequiredForApi === true };
}
async function managedRequest(session, pathname, options = {}) {
  assertUnchanged(session.record);
  const response = await request(session.endpoint, pathname, {
    ...options,
    headers: { ...options.headers, Origin: session.endpoint.base, "X-CSRF-Token": session.csrfToken },
  });
  assertUnchanged(session.record);
  return checkedResponse(response, pathname);
}
function checkedResponse(response, pathname) {
  if (response.status < 200 || response.status >= 300) {
    const code = response.body?.error?.code;
    throw new CliError(`${pathname} returned HTTP ${response.status}${typeof code === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(code) ? ` (${code})` : ""}. Response content/credentials were not logged.`);
  }
  if (!isObject(response.body)) throw new CliError(`${pathname} returned an unexpected JSON payload.`);
  return response.body;
}

async function spawnServer(instanceId) {
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  const handles = [];
  try {
    const out = fs.openSync(path.join(logsDir, "server.out.log"), "a", 0o600); handles.push(out);
    const err = fs.openSync(path.join(logsDir, "server.err.log"), "a", 0o600); handles.push(err);
    const env = { ...process.env, DOT2API_INSTANCE_ID: instanceId, DOT2API_HOST: config.host, DOT2API_PORT: String(config.port) };
    // A relative DOT2API_CONFIG must mean the same file after the child's cwd changes.
    if (config.configPath) env.DOT2API_CONFIG = path.resolve(config.configPath);
    const child = spawn(process.execPath, [serverPath], {
      cwd: root, env, detached: true, windowsHide: true, stdio: ["ignore", out, err],
    });
    const tracked = { child, exited: false, exitCode: null, error: null };
    child.on("error", (error) => { tracked.error = error.code || "spawn error"; });
    child.once("exit", (code) => { tracked.exited = true; tracked.exitCode = code; });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", (error) => reject(new CliError(`Starting Node failed (${error.code || "spawn error"}); see ${logsDir}.`)));
    });
    child.unref();
    return tracked;
  } finally {
    // The child has its own inherited file handles. The caller retains no stdio pipe.
    for (const fd of handles) fs.closeSync(fd);
  }
}

async function start(options) {
  const initial = readRuntime();
  if (initial.kind === "invalid") throw invalidRuntimeError(initial);
  if (initial.kind === "valid") {
    const state = await verifiedRuntime(initial.record);
    await managementSession(state);
    console.log(`Already running: pid=${state.record.pid} instanceId=${state.record.instanceId} ${state.endpoint.base}/`);
    if (state.endpoint.base !== configuredEndpoint.base) console.log(`INFO  configured address is ${configuredEndpoint.base}; use restart to apply changed bind settings.`);
    if (options.open) await openBrowser(state.endpoint);
    return;
  }
  if (await health(configuredEndpoint)) throw conflict(configuredEndpoint, "no matching runtime record");
  const availability = await tcpAvailability(configuredEndpoint);
  if (availability === "occupied") throw conflict(configuredEndpoint, "another listener is using this port");
  if (availability !== "free") throw new CliError(`Port availability is uncertain at ${configuredEndpoint.base}; no child was launched.`);
  if (readRuntime().kind !== "missing") throw new CliError("Runtime appeared before launch; no child was launched. Retry status.");
  const instanceId = randomUUID();
  const tracked = await spawnServer(instanceId);
  const expected = { pid: tracked.child.pid, instanceId };
  console.log(`Starting dot2api: pid=${expected.pid} instanceId=${instanceId} ${configuredEndpoint.base}/`);
  const deadline = Date.now() + options.waitMs;
  while (Date.now() < deadline) {
    const state = readRuntime();
    if (state.kind === "invalid") throw invalidRuntimeError(state);
    if (state.kind === "valid" && (state.record.pid !== expected.pid || state.record.instanceId !== instanceId)) throw conflict(configuredEndpoint, "another runtime appeared during startup");
    const response = await health(configuredEndpoint, Math.max(1, Math.min(1000, deadline - Date.now())));
    if (response && !matchesHealth(response, expected)) throw conflict(configuredEndpoint, "health does not belong to the launched instance");
    if (response && state.kind === "valid") {
      assertUnchanged(state.record);
      if (state.endpoint.base !== configuredEndpoint.base) throw new CliError("The launched instance published a different bind address; runtime was preserved.");
      await managementSession({ ...state, health: response.body });
      console.log(`OK  ${state.endpoint.base}/  backend=${display(response.body.backend)} version=${display(response.body.version)}`);
      console.log(`Logs: ${logsDir}; health means service + local management readiness, not token/model access.`);
      if (options.open) await openBrowser(state.endpoint);
      return;
    }
    if (tracked.exited || tracked.error) throw new CliError(`Server exited before readiness (code=${tracked.exitCode ?? tracked.error ?? "unknown"}). Inspect ${logsDir}; existing services/records were left untouched.`);
    await delay(200);
  }
  throw new CliError(`Startup timed out after ${options.waitMs / 1000}s. The launched child was left untouched; inspect ${logsDir} and run status. No token or model generation was attempted.`);
}

async function stop(options) {
  const initial = readRuntime();
  if (initial.kind === "missing") {
    console.log("No managed runtime record; no shutdown request or process signal was sent.");
    legacyDiagnostic();
    return;
  }
  if (initial.kind === "invalid") throw invalidRuntimeError(initial);
  const state = await verifiedRuntime(initial.record);
  // Re-read the complete record after /health, immediately before disclosing its control token.
  assertUnchanged(state.record);
  let response;
  try {
    response = await request(state.endpoint, "/_control/shutdown", {
      method: "POST", timeoutMs: 5000,
      headers: { "Content-Type": "application/json", "X-Dot2api-Control": state.record.controlToken }, body: "{}",
    });
  } catch { throw new CliError("Shutdown acknowledgement was not received. Runtime preserved; no process signal or forced cleanup was attempted."); }
  if (response.status !== 200 || response.body?.ok !== true) throw new CliError(`Shutdown was not acknowledged (HTTP ${response.status}); runtime and processes were left untouched.`);
  console.log(`Shutdown accepted: pid=${state.record.pid} instanceId=${state.record.instanceId}`);
  const deadline = Date.now() + options.waitMs;
  while (Date.now() < deadline) {
    const current = readRuntime();
    if (current.kind === "invalid") throw invalidRuntimeError(current);
    if (current.kind === "valid" && !sameRecord(current.record, state.record)) throw conflict(state.endpoint, "replacement runtime appeared during shutdown");
    const responseHealth = await health(state.endpoint, Math.max(1, Math.min(1000, deadline - Date.now())));
    if (responseHealth && !matchesHealth(responseHealth, state.record)) throw conflict(state.endpoint, "replacement listener appeared during shutdown");
    if (!responseHealth && current.kind === "missing") {
      console.log("Stopped: managed health endpoint closed and the server removed its own runtime record.");
      return;
    }
    await delay(200);
  }
  throw new CliError(`Shutdown was accepted but cleanup did not finish within ${options.waitMs / 1000}s. No force signal was sent; check status and preserve the runtime record.`);
}

async function status() {
  const initial = readRuntime();
  if (initial.kind === "missing") {
    const response = await health(configuredEndpoint);
    if (response) throw conflict(configuredEndpoint, "listener has no managed runtime record");
    console.log(`Not running as a managed instance at ${configuredEndpoint.base}; runtime.json is absent.`);
    legacyDiagnostic();
    process.exitCode = 1;
    return;
  }
  const state = await verifiedRuntime();
  console.log(`Running: pid=${state.record.pid} instanceId=${state.record.instanceId}`);
  console.log(`Service: ${display(state.health.service)} version=${display(state.health.version)} backend=${display(state.health.backend)} uptime=${display(state.health.uptime_s)}s`);
  console.log(`UI: ${state.endpoint.base}/  startedAt=${display(state.record.startedAt)}`);
  console.log("Identity verified with runtime.json + /health; no catalog or generation request was made.");
}

function printBots(payload) {
  if (!Array.isArray(payload.data)) throw new CliError("/api/bots returned no metadata list.");
  if (!payload.data.length) console.log("INFO  Bots: none configured; the service can still be healthy and managed.");
  for (const bot of payload.data) {
    const credential = isObject(bot.credential) ? bot.credential : {};
    const configured = credential.configured === true ? "yes" : credential.configured === false ? "no" : "unknown";
    const source = ["local", "token"].includes(credential.source) ? credential.source : "unknown";
    console.log(`INFO  Bot ${display(bot.id)}${bot.id === payload.defaultBotId ? " [default]" : ""}: ${display(bot.name)} mode=${display(bot.mode)} enabled=${bot.enabled === true} credentials configured=${configured} source=${source}`);
  }
}
async function doctor() {
  console.log(`PASS  Node ${process.version} (required >=22); ${process.platform}/${os.arch()}`);
  console.log(`INFO  Backend=${display(config.backend)}; /v1 API key configured=${Boolean(config.apiKey)}`);
  const imageKeyConfigured=Boolean(process.env.DOT2API_IMAGE_API_KEY?.trim());
  const imageReady=Boolean(config.apiKey)&&imageKeyConfigured;
  console.log(`INFO  Image API configuration for this shell=${imageReady?"ready":"disabled"} (official OpenAI; upstream entitlement not checked).`);
  if(imageKeyConfigured&&!config.apiKey)console.log("WARN  Image API requires a separate local DOT2API_API_KEY before the service can start.");
  if(config.backend==="aeon")console.log("INFO  Local workspace writes are not provided by this ASB HTTP mode. Codex client workspace/approval settings are separate.");
  let state;
  try {
    state = await verifiedRuntime();
    console.log(`PASS  Service ${state.endpoint.base}: identity verified, version=${display(state.health.version)} backend=${display(state.health.backend)}`);
    const session = await managementSession(state);
    console.log("PASS  Local management: /api/system identity + CSRF metadata available");
    console.log(`INFO  Client Base URL: ${state.endpoint.base}/v1; running instance requires API key=${session.apiKeyRequired}`);
    if(state.endpoint.base!==configuredEndpoint.base){
      const availability=await tcpAvailability(configuredEndpoint);
      const detail={free:"no TCP listener",occupied:"a TCP listener is present; ownership is unverified",uncertain:"TCP status is uncertain"};
      console.log(`WARN  Configured address ${configuredEndpoint.base} differs from the running instance (${detail[availability]}). Use the verified Client Base URL.`);
    }
    printBots(await managedRequest(session, "/api/bots"));
  } catch (error) {
    console.log(`WARN  Service/management: ${display(error.message)}`);
    console.log("INFO  Bots: credentials configured=unknown until managed metadata is available.");
    const portState=await tcpAvailability(configuredEndpoint);
    const detail={free:"no TCP listener",occupied:"TCP listener present; no process was adopted or stopped",uncertain:"TCP status could not be determined"};
    console.log(`INFO  Configured address ${configuredEndpoint.base}: ${detail[portState]}.`);
    legacyDiagnostic();
    process.exitCode = 1;
  }
  console.log("INFO  The desktop App may be closed. Each Bot token still needs permission for the requested upstream model.");
  console.log("INFO  Credentials are reported from metadata only; credential files, catalogs and generation were not probed.");
}

async function openBrowser(address = configuredEndpoint, printOnly = false) {
  const url = `${address.base}/`;
  console.log(`Management UI: ${url}`);
  if (printOnly) return;
  const executable = process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const launchArgs = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  try {
    const child = spawn(executable, launchArgs, { detached: true, windowsHide: true, stdio: "ignore" });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
  } catch { console.log("INFO  Browser launch did not complete; open the URL above manually."); }
}

async function bots() {
  const [action = "list", id, ...input] = args;
  if (!["list", "models", "check", "test", "default"].includes(action)) throw new CliError("Usage: bots [list|models <id>|check <id>|test <id> <input>|default <id>]", 2);
  if (action !== "list" && (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(id))) throw new CliError("A Bot id (letters, digits, underscore or dash; 1-80 characters) is required.", 2);
  if ((action === "list" && args.length > 1) || (action !== "test" && input.length)) throw new CliError("Unexpected Bot arguments.", 2);
  if (action === "test" && !input.join(" ").trim()) throw new CliError("Usage: bots test <id> <input>; this explicitly generates a response.", 2);
  const session = await managementSession(await verifiedRuntime());
  if (action === "list") return printBots(await managedRequest(session, "/api/bots"));
  const pathname = `/api/bots/${encodeURIComponent(id)}/${action}`;
  const payload = await managedRequest(session, pathname, action === "models" ? { timeoutMs: 30000 } : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action === "test" ? { input: input.join(" ") } : {}), timeoutMs: action === "test" ? 900000 : 30000,
  });
  if (action === "models") {
    for (const model of payload.data ?? []) console.log(display(model.id));
  } else if (action === "test") {
    console.log(`model=${display(payload.model)} audit=${payload.audit?.pass === true ? "PASS" : "FAIL"}`);
    console.log(payload.text ?? "");
  } else if (action === "default") console.log(`Default Bot selected: ${display(id)}`);
  else console.log(`Bot ${display(id)} catalog check completed; no generation was requested.`);
}

async function api(pathname, options = {}) {
  const state = await verifiedRuntime();
  const headers = { ...options.headers };
  if (config.apiKey) {
    if (!isToken(config.apiKey)) throw new CliError("Configured API key is not a valid HTTP header value.");
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  const response = await request(state.endpoint, pathname, { ...options, headers });
  assertUnchanged(state.record);
  return checkedResponse(response, pathname);
}
async function audit(spec) {
  const names = String(spec ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  if (!names.length || names.length > 50) throw new CliError("Usage: audit model1,model2 (1-50 models); this explicitly generates audit replies.", 2);
  for (const model of names) {
    const payload = await api("/v1/dot/audit", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model }), timeoutMs: 900000,
    });
    console.log(`${payload.audit?.pass === true ? "PASS" : "FAIL"} ${display(model)} returned=${display(payload.model ?? payload.audit?.observedModel)} attempts=${payload.audit?.attempts?.length ?? 0}`);
    if (payload.audit?.pass !== true) process.exitCode = 1;
  }
}
async function gateList() {
  // v4 exposes real audit evidence in trace metadata rather than the old gate cache.
  const payload = await api("/v1/dot/trace");
  console.log("Recent audit evidence (read-only; not a model-access guarantee):");
  const verdicts = Array.isArray(payload.events) ? payload.events : [];
  for (const verdict of verdicts) console.log(`${verdict.pass === true ? "PASS" : "FAIL"} ${display(verdict.model)} returned=${display(verdict.observedModel)} at=${display(verdict.at)}`);
  if (!verdicts.length) console.log("(no recorded audit evidence)");
}
async function assign() {
  if (args.some((value) => value !== "--probe")) throw new CliError("Usage: assign [--probe] (the optional flag explicitly generates audit replies)", 2);
  const payload = await api("/v1/dot/dispatch");
  for (const item of payload.agents ?? []) console.log(`${display(item.role)} model=${display(item.model)} effort=${display(item.effort)} -> ${display(item.route?.provider)}/${display(item.route?.model)}`);
  if (args.includes("--probe")) {
    const names = [...new Set((payload.agents ?? []).map((item) => item.model).filter(Boolean))];
    if (names.length) await audit(names.join(","));
  }
}
async function dispatch() {
  const [role, ...prompt] = args;
  if (!role || !prompt.join(" ").trim()) throw new CliError('Usage: dispatch <role> "<prompt>"', 2);
  const payload = await api("/v1/dot/dispatch/run", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role, input: prompt.join(" ") }), timeoutMs: 900000,
  });
  console.log(`role=${display(role)} model=${display(payload.model)} audit=${payload.audit?.pass === true ? "PASS" : "FAIL"}`);
  console.log(payload.text ?? "");
  if (payload.audit?.pass !== true) process.exitCode = 1;
}
function usage() {
  console.log(`Usage: node scripts/dot2api.mjs <command>
  start|restart [--open] [--wait-seconds N]  Detached Node service; identity + management readiness
  stop [--wait-seconds N]                  Matching runtime + health -> token-authenticated shutdown
  status                                  Runtime identity and health only
  doctor                                  Node, service/port, Bot and image metadata; no generation
  open [--print]                          Open the management UI (or only print its URL)
  bots [list|models <id>|check <id>|test <id> <input>|default <id>]
  audit <model1,model2> | probe <models>    Explicit upstream generation/audit
  gate | assign [--probe] | dispatch <role> <prompt>
Configuration comes from loadConfig (including DOT2API_HOST/PORT/CONFIG/API_KEY).
A missing/legacy PID file grants no process ownership. Stale runtime/lock records are preserved.`);
}

async function main() {
  if (command === "help" || command === "--help" || args.includes("--help")) return usage();
  if (Number(process.versions.node.split(".")[0]) < 22) throw new CliError(`Node >=22 is required; current runtime is ${process.version}.`);
  const { loadConfig } = await import(pathToFileURL(path.join(root, "src", "config.js")).href);
  config = loadConfig();
  configuredEndpoint = endpoint(config.host, config.port);
  switch (command) {
    case "start": { const options = controlOptions(30); return withManagerLock(() => start(options)); }
    case "stop": { const options = controlOptions(15); return withManagerLock(() => stop(options)); }
    case "restart": { const options = controlOptions(30); return withManagerLock(async () => { await stop(options); await start(options); }); }
    case "status": if (args.length) throw new CliError("Usage: status", 2); return status();
    case "doctor": if (args.length) throw new CliError("Usage: doctor", 2); return doctor();
    case "open": {
      if (args.some((value) => value !== "--print")) throw new CliError("Usage: open [--print]", 2);
      const state = readRuntime();
      return openBrowser(state.kind === "valid" ? state.endpoint : configuredEndpoint, args.includes("--print"));
    }
    case "bots": return bots();
    case "audit": case "probe": if (args.length !== 1) throw new CliError("Usage: audit <model1,model2>", 2); return audit(args[0]);
    case "gate": if (args.length) throw new CliError("Usage: gate", 2); return gateList();
    case "assign": return assign();
    case "dispatch": return dispatch();
    default: usage(); throw new CliError(`Unknown command: ${display(command)}`, 2);
  }
}

try { await main(); }
catch (error) {
  console.error(`ERROR ${error instanceof CliError ? error.message : `Command failed (${error.code || "configuration/I/O error"}); no process cleanup was attempted.`}`);
  process.exitCode = error instanceof CliError ? error.exitCode : 1;
}
