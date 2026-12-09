import { usageFromCodex } from "./translate.js";
import { extractNearest, sameFamily } from "./errors.js";

/**
 * Runs Codex turns on top of the app-server protocol and streams normalized events.
 *
 * One attempt = one ephemeral thread + one turn. If the channel reports the model
 * is no longer served (magpie: "nearest now: …"), `runTurn` reroutes to the nearest
 * available channel once, so a client asking for an unavailable dot model still gets
 * an answer instead of a 404.
 */
export class Engine {
  constructor({ config, logger, pool }) {
    this.config = config;
    this.logger = logger;
    this.pool = pool;
  }

  async runTurn(args) {
    const maxReroutes = args.noReroute || this.config.routing?.rerouteOnUnavailable === false ? 0 : Number(this.config.routing?.maxReroutes ?? 1);
    let attempt = 0;
    let route = args.route;
    let state = await this.#attempt({ ...args, route });

    while (state.status !== "completed" && attempt < maxReroutes) {
      const nearest = extractNearest(state.error?.message);
      if (!nearest.length) break;
      attempt++;
      const nextModel = nearest.find((id) => id !== route.model) ?? nearest[0];
      this.logger.warn("rerouting unavailable model", { from: route.model, to: nextModel, reason: "nearest-now" });
      args.handlers?.reroute?.({ from: route.model, to: nextModel, reason: "nearest-now" });
      route = { ...route, model: nextModel, source: "nearest", reroutedFrom: route.reroutedFrom ?? args.route.model };
      state = await this.#attempt({ ...args, route });
    }

    state.route = route;
    args.handlers?.done?.({ status: state.status, state });
    return state;
  }

  async #attempt({ route, effort, systemText, turnText, trace = () => {}, signal, handlers = {} }) {
    const server = await this.pool.acquire();
    const started = Date.now();
    let finished = false;
    let unsubscribe = null;
    let resolveSettle;
    const settle = new Promise((resolve) => {
      resolveSettle = resolve;
    });

    const state = {
      text: "",
      reasoning: "",
      itemId: null,
      usage: null,
      status: "in_progress",
      error: null,
      confirmedModel: null,
      confirmedProvider: null,
      confirmedEffort: null,
      warnings: [],
      threadId: null,
      turnId: null,
      route,
      reroutedFrom: route.reroutedFrom ?? null,
      durationMs: 0,
    };

    const emit = (name, payload) => {
      const fn = handlers[name];
      if (!fn) return;
      try {
        fn(payload, state);
      } catch (err) {
        this.logger.warn("stream handler error", { name, error: err.message });
      }
    };

    const settleOnce = (status) => {
      if (finished) return;
      finished = true;
      state.status = status;
      state.durationMs = Date.now() - started;
      try {
        unsubscribe?.();
      } catch {
        /* ignore */
      }
      this.pool.release(server);
      resolveSettle(state);
    };

    const handler = (msg) => {
      const { method, params = {} } = msg;
      trace(method, params);
      switch (method) {
        case "thread/started":
          state.threadId = params.thread?.id ?? state.threadId;
          break;
        case "turn/started":
          state.turnId = params.turn?.id ?? state.turnId;
          break;
        case "warning": {
          const message = params.message ?? "";
          if (/unrecognized configuration settings/.test(message)) break;
          state.warnings.push(message);
          const m = message.match(/recorded with model '([^']+)' but is resuming with '([^']+)'/);
          if (m) {
            state.confirmedModel = m[2];
            emit("route_hint", { confirmedModel: m[2], raw: message });
          }
          break;
        }
        case "model/rerouted":
          state.confirmedModel = params.toModel ?? state.confirmedModel;
          emit("route_hint", { confirmedModel: state.confirmedModel, from: params.fromModel, to: params.toModel, reason: params.reason });
          break;
        case "rawResponseItem/completed": {
          const blob = JSON.stringify(params.item ?? {});
          const model = blob.match(/The current model is ([a-z0-9.\-/]+)/i);
          const eff = blob.match(/"reasoning"\s*:\s*\{\s*"effort"\s*:\s*"([a-z]+)"/i) ?? blob.match(/"effort"\s*:\s*"([a-z]+)"/i);
          if (model) state.confirmedModel = model[1];
          if (eff) state.confirmedEffort = eff[1];
          if (model || eff) emit("route_hint", { confirmedModel: state.confirmedModel, confirmedEffort: state.confirmedEffort });
          break;
        }
        case "rawResponse/completed":
          if (params.usage) state.usage = usageFromCodex({ total: params.usage });
          break;
        case "item/started":
          if (params.item?.type === "agentMessage") {
            state.itemId = params.item.id;
            emit("message_start", params.item);
          }
          break;
        case "item/agentMessage/delta":
          state.text += params.delta ?? "";
          state.itemId = params.itemId ?? state.itemId;
          emit("text_delta", { delta: params.delta ?? "", itemId: state.itemId });
          break;
        case "item/reasoning/summaryTextDelta":
          state.reasoning += params.delta ?? "";
          emit("reasoning_delta", { delta: params.delta ?? "", kind: "summary", itemId: params.itemId });
          break;
        case "item/reasoning/textDelta":
          state.reasoning += params.delta ?? "";
          emit("reasoning_delta", { delta: params.delta ?? "", kind: "text", itemId: params.itemId });
          break;
        case "item/completed":
          if (params.item?.type === "agentMessage") {
            if (params.item.text && !state.text) state.text = params.item.text;
            emit("message_done", params.item);
          }
          break;
        case "thread/tokenUsage/updated":
          state.usage = usageFromCodex(params.tokenUsage);
          emit("usage", state.usage);
          break;
        case "turn/completed": {
          const turn = params.turn ?? {};
          if (turn.status && turn.status !== "completed") {
            state.error = turn.error ?? state.error ?? { message: `turn ${turn.status}` };
            emit("error", { error: state.error, phase: "turn" });
            settleOnce(turn.status);
          } else {
            settleOnce("completed");
          }
          break;
        }
        case "error":
          if (params.willRetry === false) {
            state.error = params.error;
            state.warnings.push(params.error?.message ?? "upstream error");
            emit("error", { error: params.error, phase: "stream" });
            settleOnce("failed");
          } else if (params.error?.message) {
            state.warnings.push(`retry: ${params.error.message}`);
          }
          break;
        default:
          break;
      }
    };

    const onAbort = () => {
      if (finished) return;
      if (state.threadId && state.turnId) {
        server.request("turn/interrupt", { threadId: state.threadId, turnId: state.turnId }, { timeoutMs: 5000 }).catch(() => {});
      }
      state.error = state.error ?? { message: "client aborted" };
      settleOnce("cancelled");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const hardTimeout = setTimeout(() => {
      if (finished) return;
      if (state.threadId && state.turnId) {
        server.request("turn/interrupt", { threadId: state.threadId, turnId: state.turnId }, { timeoutMs: 5000 }).catch(() => {});
      }
      state.error = { message: state.error?.message ?? `turn exceeded ${this.config.codex.turnTimeoutMs}ms` };
      emit("error", { error: state.error, phase: "timeout" });
      settleOnce("timeout");
    }, this.config.codex.turnTimeoutMs);

    try {
      const threadParams = {
        model: route.model,
        modelProvider: route.provider,
        cwd: this.config.codex.cwd,
        sandbox: this.config.codex.sandbox,
        approvalPolicy: this.config.codex.approvalPolicy,
        ephemeral: this.config.codex.ephemeral,
      };
      const base = systemText?.trim() || (this.config.chat.mode === "minimal" ? this.config.chat.baseInstructions : "");
      if (base) threadParams.baseInstructions = base;
      if (this.config.codex.threadConfig && Object.keys(this.config.codex.threadConfig).length) {
        threadParams.config = this.config.codex.threadConfig;
      }

      emit("thread_starting", { route, effort });
      const threadRes = await server.request("thread/start", threadParams, {
        timeoutMs: this.config.codex.startTimeoutMs,
        signal,
      });
      state.threadId = threadRes?.thread?.id;
      if (!state.threadId) throw new Error("codex returned no thread id");
      emit("thread_started", {
        threadId: state.threadId,
        model: threadRes.model,
        provider: threadRes.modelProvider,
        effort: threadRes.reasoningEffort,
      });

      unsubscribe = server.subscribe(state.threadId, handler);

      const turnParams = { threadId: state.threadId, input: [{ type: "text", text: turnText, text_elements: [] }] };
      if (effort) turnParams.effort = effort;
      emit("turn_starting", { effort });
      const turnRes = await server.request("turn/start", turnParams, {
        timeoutMs: this.config.codex.startTimeoutMs,
        signal,
      });
      state.turnId = turnRes?.turn?.id ?? state.turnId;
      emit("turn_started", { turnId: state.turnId });

      await settle;
    } catch (err) {
      state.error = { message: err.message, code: err.codexErrorInfo ?? null };
      emit("error", { error: state.error, phase: "request" });
      settleOnce("failed");
      await settle;
    } finally {
      clearTimeout(hardTimeout);
      signal?.removeEventListener("abort", onAbort);
      if (state.threadId) {
        try {
          const read = await server.request("thread/read", { threadId: state.threadId, includeTurns: false }, { timeoutMs: 8000 });
          const th = read?.thread ?? read;
          state.confirmedProvider = th?.modelProvider ?? route.provider;
          state.confirmedModel = state.confirmedModel ?? th?.model ?? route.model;
          state.confirmedEffort = state.confirmedEffort ?? th?.reasoningEffort ?? effort ?? null;
          emit("verified", { model: state.confirmedModel, provider: state.confirmedProvider, effort: state.confirmedEffort });
        } catch {
          /* verification is best-effort */
        }
      }
      if (!finished) settleOnce("failed");
    }

    return state;
  }
}