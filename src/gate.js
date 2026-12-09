import { slugOf } from "./upstreams.js";
import { clampEffort as clampEffortImpl } from "./efforts.js";

/**
 * Model gate — "magpie-intelligence-check" style request gating.
 *
 * Before a real turn is dispatched, a cheap probe asks the gateway the same model
 * and compares the model the gateway *says* it served with the model we asked for.
 * Mismatch -> reject, probe once more, and only a consistent answer lets the
 * request through. Verdicts are cached so normal traffic does not pay the probe.
 */

export function normalizeModelName(value = "") {
  return String(value)
    .toLowerCase()
    .replace(/^group\//, "")
    .split("/")
    .pop()
    .replace(/[[\]{}]/g, "")
    .replace(/[._\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** True when the gateway-reported model is the model we asked for (channel prefix ignored). */
export function identityMatches(expectedChannelId, reportedModel) {
  if (!reportedModel) return false;
  const expected = normalizeModelName(slugOf(expectedChannelId));
  const reported = normalizeModelName(reportedModel);
  if (!expected) return false;
  return reported === expected || reported.includes(expected) || expected.includes(reported);
}

function extractText(body) {
  try {
    const out = body?.output ?? [];
    return out
      .flatMap((item) => item?.content ?? [])
      .map((part) => part?.text ?? "")
      .join("");
  } catch {
    return "";
  }
}

export class ModelGate {
  constructor({ config, logger, catalog = null, probe = null }) {
    this.config = config;
    this.logger = logger;
    this.catalog = catalog;
    this.probeFn = probe;
    this.verdicts = new Map(); // key -> { pass, at, expected, returned, attempts, method }
    this.inflight = new Map();
  }

  get settings() {
    return {
      mode: this.config.audit?.mode ?? "strict",
      ttlMs: Number(this.config.audit?.ttlMs ?? 600000),
      failTtlMs: Number(this.config.audit?.failTtlMs ?? 60000),
      retries: Number(this.config.audit?.retries ?? 1),
      probePrompt: this.config.audit?.probePrompt ?? "Reply with exactly: OK",
      timeoutMs: Number(this.config.audit?.timeoutMs ?? 45000),
    };
  }

  key(route) {
    return `${route.provider}|${route.model}`;
  }

  cached(route) {
    const hit = this.verdicts.get(this.key(route));
    if (!hit) return null;
    const ttl = hit.pass ? this.settings.ttlMs : this.settings.failTtlMs;
    if (Date.now() - hit.at > ttl) {
      this.verdicts.delete(this.key(route));
      return null;
    }
    return { ...hit, cached: true };
  }

  remember(route, verdict) {
    this.verdicts.set(this.key(route), { ...verdict, at: Date.now(), provider: route.provider, model: route.model });
  }

  /** Manual review override (human confirmation). */
  confirm(provider, model, pass) {
    const route = { provider, model };
    this.remember(route, { pass, expected: slugOf(model), returned: "manual", attempts: 0, method: "manual" });
    return this.cached(route);
  }

  async probeOnce(route) {
    if (this.probeFn) return this.probeFn(route.model);
    const providerCat = (await this.catalog.refresh()).upstream.catalogs.get(route.provider);
    if (!providerCat?.baseUrl) {
      return { ok: false, method: "unavailable", error: `provider ${route.provider} has no HTTP baseUrl to probe` };
    }
    const url = `${String(providerCat.baseUrl).replace(/\/+$/, "")}/responses`;
    const started = Date.now();
    const headers = { "content-type": "application/json" };
    const apiKeyEnv = this.config.upstreamCatalog?.apiKeyEnv;
    if (apiKeyEnv && process.env[apiKeyEnv]) headers.authorization = `Bearer ${process.env[apiKeyEnv]}`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: route.model, input: this.settings.probePrompt, stream: false }),
        signal: AbortSignal.timeout(this.settings.timeoutMs),
      });
      const text = await res.text();
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {
        /* keep raw */
      }
      const reported = body?.model ?? body?.data?.model ?? null;
      return {
        ok: res.ok,
        status: res.status,
        reported,
        text: extractText(body),
        error: body?.error?.message ?? (res.ok ? null : text.slice(0, 300)),
        latencyMs: Date.now() - started,
        method: "gateway-probe",
        url,
      };
    } catch (err) {
      return { ok: false, status: 0, reported: null, text: "", error: err.message, latencyMs: Date.now() - started, method: "gateway-probe", url };
    }
  }

  /** Runs the gate: probe -> compare -> (on mismatch) probe again -> only consistency passes. */
  async check(route, { force = false } = {}) {
    const mode = this.settings.mode;
    if (mode === "off") return { pass: true, skipped: true, mode };

    if (!force) {
      const hit = this.cached(route);
      if (hit) return hit;
    }

    const key = this.key(route);
    if (this.inflight.has(key)) return this.inflight.get(key);

    const run = (async () => {
      const attempts = [];
      const maxAttempts = 1 + this.settings.retries;
      let verdict = null;

      for (let i = 0; i < maxAttempts; i++) {
        const probe = await this.probeOnce(route);
        const expected = slugOf(route.model);
        const pass = probe.ok && identityMatches(route.model, probe.reported);
        attempts.push({
          n: i + 1,
          ok: probe.ok,
          status: probe.status,
          reported: probe.reported,
          error: probe.error ? String(probe.error).slice(0, 300) : null,
          latencyMs: probe.latencyMs,
          match: pass,
        });
        verdict = {
          pass,
          expected,
          expected_channel: route.model,
          returned: probe.reported,
          attempts,
          method: probe.method,
          checked_at: Date.now(),
          reason: pass ? "consistent" : probe.ok ? "gateway reported a different model" : `probe failed: ${probe.error ?? probe.status}`,
        };
        if (pass) break;
        if (i < maxAttempts - 1) this.logger.warn("model gate mismatch, retrying probe", { provider: route.provider, model: route.model, reported: probe.reported });
      }

      this.remember(route, verdict);
      this.logger.info("model gate", { provider: route.provider, model: route.model, pass: verdict.pass, returned: verdict.returned, attempts: attempts.length });
      return { ...verdict, cached: false };
    })().finally(() => this.inflight.delete(key));

    this.inflight.set(key, run);
    return run;
  }

  /** Gate for an already-selected route, including declared reroute bookkeeping. */
  /** Clamp an effort value to what the target model actually supports. */
  clampEffort(raw, supported, fallback = null) {
    return clampEffortImpl(raw, supported, fallback);
  }

  async checkRoute(route) {
    const mode = this.settings.mode;
    const result = await this.check(route);
    return {
      ...result,
      mode,
      declared_reroute: Boolean(route.reroutedFrom),
      rerouted_from: route.reroutedFrom ?? null,
      blocked: mode === "strict" && !result.pass,
    };
  }

  list() {
    return [...this.verdicts.entries()].map(([key, v]) => ({ key, ...v }));
  }
}