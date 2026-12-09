import { modelDefaults, VALID_EFFORTS } from "./aeon-models.js";
import { ModelGate, normalizeModelName } from "./gate.js";
import { EFFORT_LADDER } from "./efforts.js";
import { openaiError, sendJson, newId, nowSeconds } from "./translate.js";

/**
 * HTTP surface for backend="aeon": the real Codex Cloud App Server Backend ("dot").
 * Keeps dot2api's audit gate / agent dispatch on top of the vendored gateway.
 */
export function createAeonRouter({ config, logger, gateway, gate }) {
  const modelsCache = { at: 0, data: [] };

  async function listModels(force = false) {
    if (!force && Date.now() - modelsCache.at < 60000 && modelsCache.data.length) return modelsCache.data;
    const live = await gateway.models();
    const seen = new Set();
    const data = [];
    for (const model of live) {
      const id = String(model.id ?? "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const defaults = modelDefaults(id);
      const efforts = (model.supported_reasoning_efforts ?? model.supportedReasoningEfforts ?? defaults?.efforts ?? VALID_EFFORTS).map(String);
      data.push({
        id,
        object: "model",
        created: Math.floor(Date.now() / 1000),
        owned_by: "codex-aeon",
        display_name: String(model.display_name ?? model.displayName ?? defaults?.displayName ?? id).replace(/^Codex Aeon · /, ""),
        provider: "codex-aeon",
        upstream: "codex-cloud-backend",
        kind: "dot",
        route_source: "aeon",
        quota_risk: false,
        verified: gate.cached({ provider: "codex-aeon", model: id })?.pass ?? null,
        default_reasoning_effort: defaults?.defaultEffort ?? "medium",
        supported_reasoning_efforts: efforts,
        context_window: defaults?.context ?? null,
        max_output_tokens: defaults?.output ?? null,
      });
    }
    modelsCache.at = Date.now();
    modelsCache.data = data;
    return data;
  }

  function resolveRoute(requested) {
    const raw = (requested || config.aeon.defaultModel || "gpt-6.2-astra").trim();
    const role = config.agents?.[raw];
    const name = role?.model ?? raw;
    const model = name.replace(/^codex-aeon\//i, "");
    return {
      requested: raw,
      role: role ? raw : null,
      provider: "codex-aeon",
      model,
      source: role ? `role:${raw}` : "aeon",
      quotaRisk: false,
      effort: role?.effort ?? null,
    };
  }

  async function effortFor(route, body, req) {
    const header = req.headers["x-dot2api-effort"];
    const raw = body?.reasoning?.effort ?? body?.reasoning_effort ?? body?.effort ?? header ?? route.effort ?? config.defaults.effort;
    const models = await listModels();
    const hit = models.find((m) => m.id === route.model);
    const supported = hit?.supported_reasoning_efforts ?? [...EFFORT_LADDER];
    return gate.clampEffort(raw, supported, hit?.default_reasoning_effort ?? "medium");
  }

  async function auditRoute(route) {
    const result = await gate.checkRoute(route);
    if (!result.blocked) return { route, audit: result, blocked: false };
    if (config.audit?.rejectDeclaredReroute && route.reroutedFrom) return { route, audit: result, blocked: true };
    const fallback = config.aeon.safeFallbackModel;
    if (fallback && normalizeModelName(fallback) !== normalizeModelName(route.model)) {
      const fbRoute = { ...route, model: fallback, source: "audit-fallback", reroutedFrom: route.model };
      const second = await gate.checkRoute(fbRoute);
      if (!second.blocked) return { route: fbRoute, audit: second, blocked: false, rejected: result };
    }
    return { route, audit: result, blocked: true };
  }

  function headersFor(route, audit) {
    return {
      "x-dot2api-backend": "aeon",
      "x-dot2api-provider": route.provider,
      "x-dot2api-model": route.model,
      "x-dot2api-requested": route.requested,
      ...(route.reroutedFrom ? { "x-dot2api-rerouted-from": route.reroutedFrom } : {}),
      "x-dot2api-audit": audit ? (audit.cached ? "pass-cached" : audit.pass ? "pass" : "fail") : "skipped",
      ...(audit?.returned ? { "x-dot2api-audit-model": String(audit.returned) } : {}),
    };
  }

  async function readJson(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  async function handle(req, res, url) {
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/health" || path === "/") {
      return sendJson(res, 200, {
        ok: true,
        service: "dot2api",
        backend: "aeon",
        version: "3.0.0",
        uptime_s: Math.round(process.uptime()),
        gateway: { baseUrl: gateway.baseUrl, healthy: await gateway.healthy() },
        config: {
          defaultModel: config.aeon.defaultModel,
          defaultEffort: config.defaults.effort,
          auditMode: gate.settings.mode,
          agents: Object.keys(config.agents ?? {}),
        },
      });
    }

    if (!path.startsWith("/v1/") && path !== "/wham/usage") {
      return openaiError(res, 404, `no route for ${path}`, { type: "not_found" });
    }

    if (path === "/v1/models") {
      const models = await listModels();
      return sendJson(res, 200, { object: "list", data: models });
    }
    if (path.startsWith("/v1/models/")) {
      const id = decodeURIComponent(path.slice("/v1/models/".length));
      const models = await listModels();
      const hit = models.find((m) => m.id === id);
      if (!hit) return openaiError(res, 404, `model ${id} not found`);
      return sendJson(res, 200, hit);
    }

    if ((path === "/v1/responses" || path === "/v1/chat/completions") && req.method === "POST") {
      const body = await readJson(req);
      const bodyModel = body.model;
      let route = resolveRoute(bodyModel);
      const effortInfo = await effortFor(route, body, req);
      const audited = await auditRoute(route);
      route = audited.route;
      if (audited.blocked) {
        return openaiError(res, 409, `model audit rejected: ${audited.audit.reason}`, {
          type: "model_mismatch",
          code: "model_mismatch",
          headers: headersFor(route, audited.audit),
          extra: { dot2api: { route, audit: audited.audit } },
        });
      }
      const outgoing = {
        ...body,
        model: route.model,
        ...(effortInfo.effort ? { reasoning: { ...(body.reasoning ?? {}), effort: effortInfo.effort } } : {}),
        ...(path.endsWith("chat/completions") && effortInfo.effort ? { reasoning_effort: effortInfo.effort } : {}),
      };
      const query = url.search || "";
      return gateway.proxyJson(res, `${path}${query}`, outgoing, headersFor(route, audited.audit));
    }

    if (path === "/v1/dot/efforts" && req.method === "GET") {
      const model = url.searchParams.get("model") || config.aeon.defaultModel;
      const models = await listModels();
      const hit = models.find((m) => m.id === model);
      const supported = hit?.supported_reasoning_efforts ?? [...EFFORT_LADDER];
      const requested = url.searchParams.get("effort");
      return sendJson(res, 200, {
        model,
        ladder: EFFORT_LADDER,
        supported,
        default: hit?.default_reasoning_effort ?? "medium",
        ...(requested ? { requested, resolved: gate.clampEffort(requested, supported, hit?.default_reasoning_effort ?? "medium") } : {}),
      });
    }

    if (path === "/v1/dot/availability" && req.method === "GET") {
      const models = await listModels();
      return sendJson(res, 200, {
        backend: "aeon",
        codex: models.map((m) => ({
          id: m.id,
          provider: m.provider,
          upstream: m.upstream,
          route_source: m.route_source,
          verified: gate.cached({ provider: "codex-aeon", model: m.id })?.pass ?? null,
          quota_risk: false,
        })),
        providers: [{ provider: "codex-aeon", baseUrl: gateway.baseUrl, type: "asb", quota: false, local: true, models: models.length, error: null }],
      });
    }

    if (path === "/v1/dot/route") {
      const name = url.searchParams.get("model") || config.aeon.defaultModel;
      const route = resolveRoute(name);
      const effort = await effortFor(route, {}, req);
      return sendJson(res, 200, { ...route, effort });
    }

    if (path === "/v1/dot/audit") {
      const body = req.method === "POST" ? await readJson(req).catch(() => ({})) : {};
      const names = body.models ?? (url.searchParams.get("model") ? url.searchParams.get("model").split(",") : [config.aeon.defaultModel]);
      const force = Boolean(body.force) || url.searchParams.get("force") === "1";
      const results = [];
      for (const name of names) {
        const route = resolveRoute(String(name).trim());
        const audit = await gate.check(route, { force });
        results.push({ requested: name, provider: route.provider, model: route.model, pass: audit.pass, cached: Boolean(audit.cached), expected: audit.expected, returned: audit.returned, attempts: audit.attempts ?? [], reason: audit.reason ?? null });
      }
      return sendJson(res, 200, { mode: gate.settings.mode, results });
    }

    if (path === "/v1/dot/gate" && req.method === "GET") {
      return sendJson(res, 200, { mode: gate.settings.mode, settings: gate.settings, verdicts: gate.list() });
    }

    if (path === "/v1/dot/gate/confirm" && req.method === "POST") {
      const body = await readJson(req).catch(() => ({}));
      if (!body.model) return openaiError(res, 400, "model is required");
      const verdict = gate.confirm("codex-aeon", body.model, body.pass !== false);
      return sendJson(res, 200, { ok: true, verdict });
    }

    if (path === "/v1/dot/dispatch" && req.method === "GET") {
      const probe = url.searchParams.get("probe") === "1";
      const agents = [];
      for (const [role, spec] of Object.entries(config.agents ?? {})) {
        const route = resolveRoute(spec.model);
        const audit = probe ? await gate.check(route) : gate.cached(route);
        agents.push({
          role,
          model: spec.model,
          effort: spec.effort ?? null,
          route: { provider: route.provider, model: route.model },
          audit: audit ? { pass: audit.pass, cached: Boolean(audit.cached), returned: audit.returned ?? null } : null,
        });
      }
      return sendJson(res, 200, { mode: gate.settings.mode, agents });
    }

    if (path === "/v1/dot/dispatch/run" && req.method === "POST") {
      const body = await readJson(req).catch(() => ({}));
      const role = body.role ?? "default";
      const spec = config.agents?.[role];
      if (!spec) return openaiError(res, 400, `unknown role ${role}`);
      const route = resolveRoute(body.model || spec.model);
      const audit = await gate.checkRoute(route);
      if (audit.blocked) {
        return openaiError(res, 409, `model audit rejected: ${audit.reason}`, { type: "model_mismatch", code: "model_mismatch", headers: headersFor(route, audit), extra: { dot2api: { role, route, audit } } });
      }
      const effort = gate.clampEffort(spec.effort ?? config.defaults.effort, (await listModels()).find((m) => m.id === route.model)?.supported_reasoning_efforts ?? [], "medium");
      const prompt = String(body.input ?? body.prompt ?? "");
      if (!prompt.trim()) return openaiError(res, 400, "input is required");
      const started = Date.now();
      const upstream = await gateway.postJson("/v1/responses", { model: route.model, input: prompt, reasoning: { effort: effort.effort } });
      return sendJson(res, 200, {
        role,
        requested_model: spec.model,
        routed: { provider: route.provider, model: route.model },
        effort,
        audit: { pass: audit.pass, returned: audit.returned ?? null },
        status: upstream.status === 200 ? "completed" : "failed",
        text: upstream.body?.output_text ?? "",
        usage: upstream.body?.usage ?? null,
        confirmed_model: upstream.body?.model ?? null,
        confirmed_effort: upstream.body?.reasoning?.effort ?? null,
        duration_ms: Date.now() - started,
        error: upstream.body?.error ?? null,
      });
    }

    if (path === "/v1/dot/selftest" && req.method === "POST") {
      const body = await readJson(req).catch(() => ({}));
      const route = resolveRoute(body.model);
      const effort = gate.clampEffort(body.effort ?? config.defaults.effort, (await listModels()).find((m) => m.id === route.model)?.supported_reasoning_efforts ?? [], "medium");
      const audit = await gate.checkRoute(route);
      const started = Date.now();
      const upstream = await gateway.postJson("/v1/responses", { model: route.model, input: body.prompt || "Reply with exactly: DOT-OK", reasoning: { effort: effort.effort } });
      return sendJson(res, 200, {
        ok: upstream.status === 200 && !upstream.body?.error,
        backend: "aeon",
        requested_model: body.model ?? config.aeon.defaultModel,
        routed_model: route.model,
        requested_effort: effort.requested,
        applied_effort: effort.effort,
        confirmed_model: upstream.body?.model ?? null,
        confirmed_effort: upstream.body?.reasoning?.effort ?? null,
        text: upstream.body?.output_text ?? "",
        usage: upstream.body?.usage ?? null,
        upstream_meta: upstream.body?.metadata ?? null,
        audit: { mode: audit.mode, pass: audit.pass, cached: Boolean(audit.cached), returned: audit.returned, attempts: audit.attempts ?? [] },
        duration_ms: Date.now() - started,
      });
    }

    if (path === "/v1/dot/usage" || path === "/wham/usage" || path === "/v1/usage") {
      const upstream = await gateway.getJson("/health").catch(() => null);
      return sendJson(res, 200, { backend: "aeon", gateway: upstream?.body ?? null, note: "dot2api reads usage from the Codex Aeon gateway; ChatGPT quota is not used by the dot channel." });
    }

    if (path === "/v1/dot/trace") {
      return sendJson(res, 200, { backend: "aeon", note: "trace is available on the appserver backend; aeon streams are proxied verbatim.", events: [] });
    }

    return openaiError(res, 404, `no route for ${req.method} ${path}`, { type: "not_found" });
  }

  return { handle, listModels, resolveRoute, gate };
}

