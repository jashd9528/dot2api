import fs from "node:fs";
import path from "node:path";
import { AppServer } from "./codex.js";
import { EFFORT_LADDER, clampEffort, sortEfforts } from "./efforts.js";
import { UpstreamRegistry, normalizeSlug, slugOf } from "./upstreams.js";
import { extractNearest, sameFamily } from "./errors.js";

/**
 * Model catalog + routing table.
 *
 *  - codex `model/list`      → the dot catalog visible inside Codex (what a client may ask for)
 *  - upstream registries     → which provider/channel can actually serve each slug
 *  - `.state/route-verified.json` → results of real probe turns (tools/probe_models.mjs)
 *
 * A request for "gpt-6.2-astra" therefore resolves to provider=magpie,
 * model=auto/gpt-6.2-astra, and is marked quota_risk:false.
 */
export class Catalog {
  constructor({ config, logger, getControl }) {
    this.config = config;
    this.logger = logger;
    this.getControl = getControl;
    this.cache = null;
    this.inflight = null;
    this.upstreams = new UpstreamRegistry({ config, logger: logger.child("upstreams"), getControl });
    this.verifiedFile = path.join(config.root, ".state", "route-verified.json");
    this.verified = this.#loadVerified();
  }

  #loadVerified() {
    try {
      return JSON.parse(fs.readFileSync(this.verifiedFile, "utf8"));
    } catch {
      return {};
    }
  }

  recordVerification(provider, model, result) {
    this.verified[`${provider}/${model}`] = { ...result, checkedAt: Date.now() };
    try {
      fs.mkdirSync(path.dirname(this.verifiedFile), { recursive: true });
      fs.writeFileSync(this.verifiedFile, JSON.stringify(this.verified, null, 2));
    } catch (err) {
      this.logger.warn("cannot persist route verification", err.message);
    }
  }

  verificationOf(provider, model) {
    return this.verified[`${provider}/${model}`] ?? null;
  }

  async refresh(force = false) {
    const ttl = Number(this.config.upstreamCatalog.ttlMs ?? 300000);
    if (!force && this.cache && Date.now() - this.cache.fetchedAt < ttl) return this.cache;
    if (this.inflight) return this.inflight;

    this.inflight = (async () => {
      const control = await this.getControl();
      const [modelsRes, upstream] = await Promise.all([
        control.request("model/list", {}, { timeoutMs: 30000 }).catch((err) => {
          this.logger.warn("model/list failed", err.message);
          return { data: [] };
        }),
        this.upstreams.refresh(true),
      ]);

      const codexModels = (modelsRes?.data ?? []).map((m) => {
        const id = m.model ?? m.id;
        const efforts = sortEfforts((m.supportedReasoningEfforts ?? []).map((e) => (typeof e === "string" ? e : e.reasoningEffort)));
        return {
          id,
          codexId: m.id,
          displayName: m.displayName ?? id,
          description: m.description ?? "",
          hidden: Boolean(m.hidden),
          defaultEffort: m.defaultReasoningEffort ?? null,
          efforts: efforts.length ? efforts : [...EFFORT_LADDER],
          raw: m,
        };
      });

      // Provider "auto": pick the first local, non-quota gateway that actually lists models.
      if (this.config.defaults.provider === "auto" || !upstream.catalogs.has(this.config.defaults.provider)) {
        const usable = (cat) => cat && !cat.quota && cat.ids.size > 0;
        const pick =
          upstream.order.find((pid) => usable(upstream.catalogs.get(pid)) && upstream.catalogs.get(pid).local) ??
          upstream.order.find((pid) => usable(upstream.catalogs.get(pid))) ??
          upstream.order[0];
        if (pick) {
          this.config.defaults.provider = pick;
          this.logger.info("provider auto-selected", { provider: pick });
        }
      }

      this.cache = {
        fetchedAt: Date.now(),
        codexModels,
        upstream,
        byId: new Map(codexModels.map((m) => [m.id, m])),
      };
      this.logger.info("catalog refreshed", {
        codexModels: codexModels.length,
        upstreamIds: upstream.totalIds,
        providers: upstream.order,
        slugs: upstream.slugIndex.size,
      });
      return this.cache;
    })().finally(() => {
      this.inflight = null;
    });

    return this.inflight;
  }

  effortsOf(modelId) {
    const model = this.cache?.byId.get(modelId);
    return {
      supported: model?.efforts ?? [...EFFORT_LADDER],
      default: model?.defaultEffort ?? this.config.defaults.effort ?? "high",
    };
  }

  /** Healthiest same-family route we can prove works (used when a slug is gone). */
  #safeRouteFor(slug) {
    const safeModel = this.config.routing?.safeFallbackModel;
    if (!safeModel || normalizeSlug(safeModel) === normalizeSlug(slug)) return null;
    if (!sameFamily(slug, safeModel)) return null;
    const upstream = this.cache?.upstream;
    if (!upstream) return null;
    const candidates = this.upstreams.candidatesForSlug(safeModel);
    if (!candidates.length) return null;
    const ranked = this.#rankCandidates(safeModel, candidates, upstream);
    for (const cand of ranked) {
      if (this.verificationOf(cand.provider, cand.id)?.ok === false) continue;
      return { provider: cand.provider, model: cand.id, safeModel };
    }
    return null;
  }
  /** Best route for a client-facing name. Never throws: always returns a route + reason. */
  async resolve(requested) {
    const route = await this.#resolveBase(requested);
    return this.#applyVerification(route);
  }

  /**
   * If a real probe proved a channel does not serve this model, honour the
   * gateway's own "nearest now: …" hint up-front instead of paying a doomed round trip.
   */
  #applyVerification(route) {
    if (this.config.routing?.rerouteOnUnavailable === false) return route;
    const verified = this.verified[`${route.provider}/${route.model}`];
    if (verified?.ok !== false) return route;
    const nearest = extractNearest(verified.error).filter((id) => sameFamily(route.model, id));
    const safe = this.#safeRouteFor(route.model);
    if (safe) {
      const providerCat = this.cache?.upstream.catalogs.get(safe.provider);
      return {
        ...route,
        provider: safe.provider,
        model: safe.model,
        source: "rerouted:safe-fallback",
        quotaRisk: providerCat?.quota ?? false,
        reroutedFrom: route.reroutedFrom ?? route.model,
        verified: this.verificationOf(safe.provider, safe.model)?.ok ?? null,
      };
    }
    if (!nearest.length) return route;
    const pick = nearest.find((id) => id !== route.model) ?? nearest[0];
    return { ...route, model: pick, source: "nearest", reroutedFrom: route.reroutedFrom ?? route.model, verified: null, alternatives: nearest };
  }

  /**
   * Slugs whose channel is gone, with the gateway's own replacement suggestion,
   * learned from earlier verification runs (tools/probe_models.mjs or POST /v1/dot/probe).
   */
  #nearestForSlug(slug) {
    const key = normalizeSlug(slug);
    const hits = [];
    for (const [pair, entry] of Object.entries(this.verified)) {
      if (entry?.ok !== false) continue;
      const slash = pair.indexOf("/");
      if (slash < 0) continue;
      const provider = pair.slice(0, slash);
      const model = pair.slice(slash + 1);
      if (normalizeSlug(slugOf(model)) !== key) continue;
      const hints = (entry.nearest?.length ? entry.nearest : extractNearest(entry.error)).filter((id) => sameFamily(model, id));
      if (!hints.length) continue;
      const nearest = hints;
      const providerCat = this.cache?.upstream.catalogs.get(provider);
      hits.push({ provider, nearest, quota: providerCat?.quota ?? false, local: providerCat?.local ?? false });
    }
    hits.sort((a, b) => Number(a.quota) - Number(b.quota) || Number(b.local) - Number(a.local));
    return hits[0] ?? null;
  }

  async #resolveBase(requested) {
    const name = (requested || this.config.defaults.model).trim();

    // agent role -> model assignment (sub-agent dispatch policy)
    const role = this.config.agents?.[name];
    if (role?.model && role.model !== name) {
      const inner = await this.#resolveBase(role.model);
      return { ...inner, requested: name, role: name, effort: role.effort ?? null, source: `role:${name}` };
    }

    const alias = this.config.modelAliases?.[name];
    if (alias) {
      const route =
        typeof alias === "string"
          ? { provider: alias.includes("/") ? this.config.defaults.provider : this.config.defaults.fallbackProvider, model: alias }
          : { provider: alias.provider ?? this.config.defaults.provider, model: alias.model ?? name };
      return { requested: name, ...route, source: "alias", quotaRisk: route.provider === this.config.defaults.fallbackProvider };
    }

    const cat = await this.refresh();
    const { upstream } = cat;

    // explicit channel id, e.g. "aa/gpt-6.2-sol" or "auto/gpt-6.2-astra"
    if (name.includes("/")) {
      const owner = upstream.order.find((pid) => upstream.catalogs.get(pid)?.ids.has(name));
      const provider = owner ?? this.config.defaults.provider;
      return {
        requested: name,
        provider,
        model: name,
        source: owner ? "explicit-channel" : "explicit-channel-unlisted",
        quotaRisk: upstream.catalogs.get(provider)?.quota ?? false,
        verified: this.verificationOf(provider, name)?.ok ?? null,
        available: true,
      };
    }

    // exact id published by some gateway
    const exact = upstream.order.find((pid) => upstream.catalogs.get(pid)?.ids.has(name));
    if (exact) {
      return {
        requested: name,
        provider: exact,
        model: name,
        source: "exact-id",
        quotaRisk: upstream.catalogs.get(exact)?.quota ?? false,
        verified: this.verificationOf(exact, name)?.ok ?? null,
        available: true,
      };
    }

    const candidates = this.upstreams.candidatesForSlug(name);
    if (candidates.length) {
      const ranked = this.#rankCandidates(name, candidates, upstream);
      const best = ranked[0];
      return {
        requested: name,
        provider: best.provider,
        model: best.id,
        source: best.prefix ? `channel:${best.prefix}` : "slug-match",
        quotaRisk: best.quota,
        verified: this.verificationOf(best.provider, best.id)?.ok ?? null,
        available: true,
        alternatives: ranked.slice(1, 6).map((c) => `${c.provider}/${c.id}`),
      };
    }

    // 0. a previous probe proved this slug is gone and told us what replaced it
    if (this.config.routing?.onUnavailable !== "quota") {
      const hint = this.#nearestForSlug(name);
      if (hint) {
        const proven = hint.nearest.find((id) => this.verificationOf(hint.provider, id)?.ok === true);
        const safe = this.#safeRouteFor(name);
        const target = proven
          ? { provider: hint.provider, model: proven, why: "verified-hint" }
          : safe
            ? { provider: safe.provider, model: safe.model, why: "safe-fallback" }
            : { provider: hint.provider, model: hint.nearest[0], why: "hint" };
        return {
          requested: name,
          provider: target.provider,
          model: target.model,
          source: `nearest-cached:${target.why}`,
          quotaRisk: hint.quota,
          verified: this.verificationOf(target.provider, target.model)?.ok ?? null,
          reroutedFrom: name,
          alternatives: hint.nearest,
        };
      }
    }
    // last resort 1: let the default gateway auto-route the bare slug
    if (this.config.upstreamCatalog.autoRoute) {
      const provider = this.config.defaults.provider;
      const model = `${this.config.upstreamCatalog.autoRoute}/${name}`;
      return {
        requested: name,
        provider,
        model,
        source: "auto-route",
        quotaRisk: upstream.catalogs.get(provider)?.quota ?? false,
        verified: this.verificationOf(provider, model)?.ok ?? null,
        available: true,
        unlisted: true,
      };
    }

    // last resort 2: the account provider (may consume quota)
    return {
      requested: name,
      provider: this.config.defaults.fallbackProvider,
      model: name,
      source: "fallback-provider",
      quotaRisk: true,
      verified: this.verificationOf(this.config.defaults.fallbackProvider, name)?.ok ?? null,
      available: true,
    };
  }

  #rankCandidates(_slug, candidates, upstream) {
    const providerPref = upstream.order;
    const prefixPref = this.config.upstreamCatalog.prefixPreference ?? [];
    const score = (cand) => {
      const providerIdx = providerPref.indexOf(cand.provider);
      const prefixIdx = cand.prefix ? prefixPref.indexOf(cand.prefix.split("/")[0]) : -1;
      const verified = this.verified[`${cand.provider}/${cand.id}`];
      let s = (providerIdx < 0 ? 900 : providerIdx) * 1000;
      s += (prefixIdx < 0 ? 400 : prefixIdx) * 10;
      if (verified?.ok === false) s += 100000; // known-bad channel
      else if (verified?.ok === true) s -= 500; // proven channel first
      if (!cand.prefix) s += 2000; // bare ids are usually not dot channels
      return s;
    };
    return [...candidates].sort((a, b) => score(a) - score(b));
  }

  resolveEffort(modelId, rawEffort) {
    const { supported, default: fallback } = this.effortsOf(modelId);
    const requested = rawEffort ?? this.config.defaults.effort ?? fallback;
    return clampEffort(requested, supported, fallback);
  }

  mapEffort(effort) {
    return this.resolveEffort(this.config.defaults.model, effort).effort;
  }

  async listModels({ includeChannels = false } = {}) {
    const cat = await this.refresh();
    const data = [];
    for (const model of cat.codexModels) {
      if (model.hidden) continue;
      const route = await this.resolve(model.id);
      const effort = this.resolveEffort(model.id, model.defaultEffort);
      data.push({
        id: model.id,
        object: "model",
        created: Math.floor(cat.fetchedAt / 1000),
        owned_by: "dot2api",
        display_name: model.displayName,
        displayName: model.displayName,
        description: model.description,
        provider: route.provider,
        upstream: route.model,
        route_source: route.source,
        kind: "dot",
        quota_risk: route.quotaRisk,
        verified: route.verified,
        default_reasoning_effort: effort.effort,
        supported_reasoning_efforts: effort.supported,
      });
    }
    if (!includeChannels) return data;
    for (const providerId of cat.upstream.order) {
      const providerCat = cat.upstream.catalogs.get(providerId);
      for (const model of providerCat?.models ?? []) {
        if (!model?.id) continue;
        if (data.some((m) => m.id === model.id)) continue;
        data.push({
          id: model.id,
          object: "model",
          created: Math.floor(cat.fetchedAt / 1000),
          owned_by: providerId,
          display_name: model.id,
          displayName: model.id,
          provider: providerId,
          upstream: model.id,
          route_source: "channel-id",
          kind: "channel",
          quota_risk: providerCat.quota,
          verified: this.verificationOf(providerId, model.id)?.ok ?? null,
          default_reasoning_effort: this.config.defaults.effort,
          supported_reasoning_efforts: [...EFFORT_LADDER],
        });
      }
    }
    return data;
  }

  async usage() {
    const control = await this.getControl();
    const account = await control.request("account/read", {}, { timeoutMs: 20000 }).catch(() => null);
    return {
      account: account?.account ?? null,
      plan: control.account?.planType ?? account?.account?.planType ?? null,
      authMode: control.account?.authMode ?? account?.account?.authMode ?? null,
      rateLimits: control.rateLimits?.rateLimits ?? null,
      rateLimitsUpdatedAt: control.rateLimits?.receivedAt ?? null,
      note: "Read from codex app-server notifications; dot channels outside the OpenAI provider never touch ChatGPT quota.",
    };
  }

  /** Provider table for /v1/dot/providers. */
  async providers() {
    const cat = await this.refresh();
    return cat.upstream.order.map((pid) => {
      const providerCat = cat.upstream.catalogs.get(pid);
      return {
        provider: pid,
        baseUrl: providerCat.baseUrl,
        type: providerCat.type,
        quota: providerCat.quota,
        local: providerCat.local,
        models: providerCat.ids.size,
        error: providerCat.error,
      };
    });
  }

  async close() {
    await this.upstreams.close?.();
  }
}

/** One shared control app-server for catalog/provider/account queries. */
export function createControl({ config, logger }) {
  let control = null;
  let starting = null;
  const ensure = async () => {
    if (control?.state === "ready") return control;
    if (starting) return starting;
    starting = (async () => {
      const srv = new AppServer({
        exe: config.codex.exe,
        cwd: config.codex.cwd,
        logger: logger.child("control"),
        extraArgs: config.codex.args ?? [],
      });
      await srv.start();
      srv.on("exit", () => {
        if (control === srv) control = null;
      });
      control = srv;
      return srv;
    })().finally(() => {
      starting = null;
    });
    return starting;
  };
  return { ensure, get current() { return control; }, close: async () => control?.stop() };
}