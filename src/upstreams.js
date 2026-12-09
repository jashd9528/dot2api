/**
 * Upstream discovery.
 *
 * dot2api never hardcodes a gateway. It asks `codex app-server` for the provider
 * table (modelProvider/list) and, for every OpenAI-compatible gateway that has a
 * baseUrl, downloads `<baseUrl>/models`. That makes the proxy portable: on a new
 * machine it automatically finds whatever local/remote gateway Codex is using.
 */
export function slugOf(id) {
  if (typeof id !== "string") return "";
  const parts = id.split("/");
  return parts[parts.length - 1] ?? id;
}

export function normalizeSlug(slug) {
  return String(slug ?? "")
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, "") // [1M], [free], [次] ...
    .replace(/-fp-k\d+$/g, "")
    .replace(/-(thinking|reasoning)$/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function isLoopback(url) {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

export class UpstreamRegistry {
  constructor({ config, logger, getControl }) {
    this.config = config;
    this.logger = logger;
    this.getControl = getControl;
    this.cache = null;
    this.inflight = null;
  }

  async refresh(force = false) {
    const ttl = Number(this.config.upstreamCatalog.ttlMs ?? 300000);
    if (!force && this.cache && Date.now() - this.cache.fetchedAt < ttl) return this.cache;
    if (this.inflight) return this.inflight;

    this.inflight = (async () => {
      const control = await this.getControl();
      const providersRes = await control
        .request("modelProvider/list", {}, { timeoutMs: 30000 })
        .catch((err) => {
          this.logger.warn("modelProvider/list failed", err.message);
          return { data: [] };
        });

      const providers = providersRes?.data ?? [];
      const catalogs = new Map();

      for (const provider of providers) {
        const type = provider.settings?.type ?? "unknown";
        const baseUrl = provider.baseUrl ?? null;
        const entry = {
          provider: provider.id,
          name: provider.name ?? provider.id,
          baseUrl,
          type,
          quota: type === "openai",
          local: baseUrl ? isLoopback(baseUrl) : type === "openai",
          ids: new Set(),
          models: [],
          error: null,
        };
        if (baseUrl) {
          const fetched = await this.#fetchModels(provider);
          entry.ids = new Set(fetched.ids);
          entry.models = fetched.models;
          entry.error = fetched.error;
        }
        catalogs.set(provider.id, entry);
      }

      for (const extra of this.config.upstreamCatalog.extraUrls ?? []) {
        if (!extra?.url || catalogs.has(extra.provider)) continue;
        const fetched = await this.#fetchUrl(extra.provider, extra.url, extra.apiKeyEnv);
        catalogs.set(extra.provider, {
          provider: extra.provider,
          name: extra.provider,
          baseUrl: extra.url.replace(/\/models$/, ""),
          type: "customGateway",
          quota: Boolean(extra.quota),
          local: isLoopback(extra.url),
          ids: new Set(fetched.ids),
          models: fetched.models,
          error: fetched.error,
        });
      }

      const order = this.#providerOrder(catalogs);
      const slugIndex = new Map();
      for (const providerId of order) {
        const cat = catalogs.get(providerId);
        for (const id of cat.ids) {
          const slug = normalizeSlug(slugOf(id));
          if (!slug) continue;
          if (!slugIndex.has(slug)) slugIndex.set(slug, []);
          slugIndex.get(slug).push({
            provider: providerId,
            id,
            prefix: id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "",
            quota: cat.quota,
            local: cat.local,
          });
        }
      }

      this.cache = {
        fetchedAt: Date.now(),
        providers,
        defaultProviderId: providersRes?.defaultProviderId ?? null,
        catalogs,
        order,
        slugIndex,
        totalIds: order.reduce((sum, id) => sum + (catalogs.get(id)?.ids.size ?? 0), 0),
      };
      this.logger.info("upstreams refreshed", {
        providers: order.map((id) => `${id}(${catalogs.get(id)?.ids.size ?? 0}${catalogs.get(id)?.error ? ",err" : ""})`),
        slugs: slugIndex.size,
      });
      return this.cache;
    })().finally(() => {
      this.inflight = null;
    });

    return this.inflight;
  }

  #providerOrder(catalogs) {
    const preferred = this.config.upstreamCatalog.providerPreference ?? [];
    const ids = [...catalogs.keys()];
    const score = (id) => {
      const preferredIdx = preferred.indexOf(id);
      if (preferredIdx >= 0) return preferredIdx;
      const cat = catalogs.get(id);
      if (cat?.quota) return 10_000; // ChatGPT quota last
      return 5_000 + (cat?.local ? 0 : 1);
    };
    return ids.sort((a, b) => score(a) - score(b));
  }

  async #fetchModels(provider) {
    const baseUrl = String(provider.baseUrl ?? "").replace(/\/+$/, "");
    const apiKeyEnv = provider.settings?.auth?.envKey;
    return this.#fetchUrl(provider.id, `${baseUrl}/models`, apiKeyEnv);
  }

  async #fetchUrl(providerId, url, apiKeyEnv) {
    const headers = { accept: "application/json" };
    if (apiKeyEnv && process.env[apiKeyEnv]) headers.authorization = `Bearer ${process.env[apiKeyEnv]}`;
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const models = (body.data ?? body.models ?? []).map((m) => (typeof m === "string" ? { id: m } : m));
      return { ids: models.map((m) => m.id).filter(Boolean), models, error: null };
    } catch (err) {
      this.logger.warn("catalog fetch failed", { provider: providerId, url, error: err.message });
      return { ids: [], models: [], error: err.message };
    }
  }

  candidatesForSlug(slugKey) {
    const key = normalizeSlug(slugKey);
    return this.cache?.slugIndex.get(key) ?? [];
  }
}