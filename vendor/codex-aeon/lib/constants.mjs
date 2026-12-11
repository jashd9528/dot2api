// Verified against local OpenAI.Codex build 26.1201.5006.0 (Release 26.1201.41126)
// and live probes against https://codex-cloud-backend.chatgpt.com/grpc on 2026-12-09.

export const PROVIDER_ID = "codex-aeon"
export const PROVIDER_NAME = "Codex Aeon"
export const DISPLAY_PREFIX = "Codex Aeon · "

export const ASB_BASE_URL = "https://codex-cloud-backend.chatgpt.com"
export const ASB_GRPC_URL = `${ASB_BASE_URL}/grpc`
export const CHATGPT_WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
export const CHATGPT_CODEX_IMAGES_GEN_URL = "https://chatgpt.com/backend-api/codex/images/generations"
export const CHATGPT_CODEX_IMAGES_EDIT_URL = "https://chatgpt.com/backend-api/codex/images/edits"

// Verified in codex.exe binary (app-server-client / login auth):
export const OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token"
export const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"

export const DEFAULT_LOCAL_HOST = "127.0.0.1"
export const DEFAULT_LOCAL_PORT = 14326

export const CODEX_ORIGINATOR = "Codex Desktop"
export const CODEX_PRODUCT_SKU = "codex"
export const CODEX_USER_AGENT = "Codex Desktop/26.1201.41126 (Windows; x86_64)"

export const NPM_RESPONSES = "@ai-sdk/openai"
export const NPM_CHAT = "@ai-sdk/openai-compatible"
export const NPM_ANTHROPIC = "@ai-sdk/anthropic"

export const RPC_METHODS = Object.freeze({
  LIST_MODELS: "/oaiproto.codex_app_server_backend.DiscoveryService/ListModels",
  READ_RATE_LIMITS: "/oaiproto.codex_app_server_backend.DiscoveryService/ReadAccountRateLimits",
  PREWARM: "/oaiproto.codex_app_server_backend.ThreadService/Prewarm",
  RESUME: "/oaiproto.codex_app_server_backend.ThreadService/Resume",
  ATTACH: "/oaiproto.codex_app_server_backend.ThreadService/Attach",
  ADD_USER_MESSAGE: "/oaiproto.codex_app_server_backend.ThreadService/AddUserMessage",
  RESPOND_SERVER_REQUEST: "/oaiproto.codex_app_server_backend.ThreadService/RespondServerRequest",
  INTERRUPT_TURN: "/oaiproto.codex_app_server_backend.ThreadService/InterruptTurn",
  READ_THREAD: "/oaiproto.codex_app_server_backend.ThreadService/ReadThread",
  LIST_TURNS: "/oaiproto.codex_app_server_backend.ThreadService/ListTurns",
  READ_ADMISSION_POLICY: "/oaiproto.codex_app_server_backend.ThreadService/ReadThreadAdmissionPolicy",
  LIST_THREADS: "/oaiproto.codex_app_server_backend.ThreadService/ListThreads",
  ARCHIVE_THREAD: "/oaiproto.codex_app_server_backend.ThreadService/ArchiveThread",
})

export const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max"]
export const MAX_MODEL_CONTEXT_WINDOW = 872000
export const EFFECTIVE_MODEL_CONTEXT_WINDOW = 828400

// Verified from OpenAI.Codex 26.1201.5006.0 (app-server-host.js & ASB protobuf schemas)
// and live probes on codex-cloud-backend.chatgpt.com/grpc on 2026-12-09.
export const VALID_SERVICE_TIERS = ["fast", "flex", "ultrafast"]

// Verified live from DiscoveryService/ListModels on 2026-12-09 (exact 8 models).
export const DEFAULT_MODELS = Object.freeze([
  {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol",
    name: `${DISPLAY_PREFIX}GPT-6.2-Sol`,
    context: 500000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    defaultEffort: "medium",
    family: "6.2",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2-Astra",
    name: `${DISPLAY_PREFIX}GPT-6.2-Astra`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    defaultEffort: "high",
    family: "6.2",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    name: `${DISPLAY_PREFIX}GPT-6.1 Terra`,
    context: 500000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    defaultEffort: "medium",
    family: "6.1",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    name: `${DISPLAY_PREFIX}GPT-6.1-Sol`,
    context: 500000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    defaultEffort: "medium",
    family: "6.1",
    latest: false,
    image: true,
  },
  {
    id: "gpt-6-sol",
    displayName: "GPT-6-Sol",
    name: `${DISPLAY_PREFIX}GPT-6-Sol`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    defaultEffort: "medium",
    family: "6.0",
    latest: false,
    image: true,
  },
  {
    id: "gpt-6-luna",
    displayName: "GPT-6-Luna",
    name: `${DISPLAY_PREFIX}GPT-6-Luna`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "low",
    family: "6.0",
    latest: true,
    image: true,
  },
  {
    id: "gpt-6-astra",
    displayName: "GPT-6-Astra",
    name: `${DISPLAY_PREFIX}GPT-6-Astra`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    maxContext: MAX_MODEL_CONTEXT_WINDOW,
    defaultEffort: "high",
    family: "6.0",
    latest: false,
    image: true,
  },
  {
    id: "gpt-5.6-luna",
    displayName: "GPT-5.6-Luna",
    name: `${DISPLAY_PREFIX}GPT-5.6-Luna`,
    context: 272000,
    output: 128000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "low",
    family: "5.6",
    latest: true,
    image: true,
  },
])

export const DEFAULT_IMAGE_MODEL_ID = "gpt-image-2"
export const DEFAULT_IMAGE_BACKEND_MODEL = "gpt-6.2-sol"
export const IMAGE_MODEL_ALIASES = Object.freeze(["gpt-image-2-codex", "gpt-image-2.6", "gpt-image-1.5"])
export const DEFAULT_IMAGE_MODELS = Object.freeze([
  {
    id: DEFAULT_IMAGE_MODEL_ID,
    displayName: "GPT Image 2",
    name: `${DISPLAY_PREFIX}GPT Image 2`,
    image: true,
    backendModel: DEFAULT_IMAGE_BACKEND_MODEL,
  },
])

export const ICON_DATA_URI =
  "data:image/svg+xml;base64," +
  "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMDAgMTAwIj4" +
  "8cmVjdCB4PSI0IiB5PSI0IiB3aWR0aD0iOTIiIGhlaWdodD0iOTIiIHJ4PSIyMiIgZmlsbD0iIzE0MTgyNCIvPg" +
  "o8cGF0aCBkPSJNNTAgMjBMNzcgMzVWNjVMNTAgODBMIDIzIDY1VjM1WiIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjOThhOGMwIiBzdHJva2Utd2lkdGg9IjUiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz4" +
  "8cGF0aCBkPSJNMjMgMzVMNTAgNTBMNzcgMzVNNTAgNTBWODAiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzYwYTVmYSIgc3Ryb2tlLXdpZHRoPSI1IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz4" +
  "8Y2lyY2xlIGN4PSI1MCIgY3k9IjUwIiByPSI2IiBmaWxsPSIjZmZmZmZmIi8+PC9zdmc+"

export function normalizeEffort(raw, fallback = "medium") {
  if (!raw || typeof raw !== "string") return fallback
  const v = raw.trim().toLowerCase()
  if (["ultra", "maximum", "persistent"].includes(v)) return "max"
  if (["standard"].includes(v)) return "medium"
  if (v === "extended") return "high"
  if (v === "min") return "low"
  if (v === "extrahigh") return "xhigh"
  if (VALID_EFFORTS.includes(v)) return v
  if (v === "minimal" || v === "none") return "low"
  if (v === "extra_high" || v === "extra-high" || v === "very_high") return "xhigh"
  return fallback
}

export function normalizeServiceTier(raw, fallback = null) {
  if (raw === undefined) return fallback
  if (raw === null) return null
  if (typeof raw !== "string") return fallback
  const v = raw.trim().toLowerCase()
  if (!v) return fallback
  if (v === "default" || v === "standard" || v === "auto" || v === "none" || v === "off") return null
  if (v === "priority" || v === "fast") return "fast"
  if (v === "flex" || v === "ultrafast") return v
  return fallback
}

export function stripProviderPrefix(modelId) {
  if (!modelId || typeof modelId !== "string") return "gpt-6.2-sol"
  let m = modelId.trim()
  if (m.toLowerCase().startsWith(`${PROVIDER_ID}/`)) {
    m = m.slice(PROVIDER_ID.length + 1)
  }
  if (m.startsWith(DISPLAY_PREFIX)) {
    const label = m.slice(DISPLAY_PREFIX.length).trim()
    const hit = DEFAULT_MODELS.find((x) => x.displayName.toLowerCase() === label.toLowerCase())
    if (hit) return hit.id
    if (/^gpt image 2(?:\.6)?$/i.test(label)) return DEFAULT_IMAGE_MODEL_ID
  }
  return m || "gpt-6.2-sol"
}

export function toMagpieServiceTiers(rawTiers = undefined) {
  if (rawTiers === undefined) return ["priority"]
  if (!Array.isArray(rawTiers)) return []
  const tiers = []
  for (const raw of rawTiers) {
    const id = typeof raw === "object" && raw !== null ? raw.id : raw
    const tier = normalizeServiceTier(id, null)
    const magpieTier = tier === "fast" ? "priority" : tier
    if ((magpieTier === "priority" || magpieTier === "ultrafast") && !tiers.includes(magpieTier)) {
      tiers.push(magpieTier)
    }
  }
  return tiers
}

export function normalizeModelContextWindow(raw) {
  if (raw === true) return MAX_MODEL_CONTEXT_WINDOW
  if (raw === false || raw === null || raw === undefined) return null
  if (typeof raw === "string") {
    const value = raw.trim().toLowerCase()
    if (!value || ["default", "off", "none"].includes(value)) return null
    if (value === "max" || value === "872k") return MAX_MODEL_CONTEXT_WINDOW
    raw = Number(value)
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return null
  return Math.min(Math.floor(raw), MAX_MODEL_CONTEXT_WINDOW)
}

// The extended window is a client budget, not a way to exceed upstream limits.
export function advertisedContext(model, extended = false) {
  const baseline = model.context || getModelContextWindow(model.id)
  const upstream = model.upstreamContext
  if (!Number.isSafeInteger(upstream) || upstream < 1) return baseline
  if (!extended) return Math.min(baseline, upstream)
  return Math.min(upstream, EFFECTIVE_MODEL_CONTEXT_WINDOW)
}

export function getModelContextWindow(modelId) {
  const id = stripProviderPrefix(modelId)
  return DEFAULT_MODELS.find((model) => model.id === id)?.context ?? 272000
}

export function clampEffortForModel(modelId, effort) {
  const normalized = normalizeEffort(effort, "medium")
  // Codex accepts max for all currently exposed models, including the Luna family.
  return normalized
}

export function mapThinkingBudgetToEffort(budgetTokens) {
  const budget = Number(budgetTokens)
  if (!Number.isFinite(budget) || budget <= 0) return "low"
  if (budget <= 4096) return "low"
  if (budget <= 16384) return "medium"
  if (budget <= 28000) return "high"
  if (budget <= 48000) return "xhigh"
  return "max"
}

export function isImageGenerationModel(modelId) {
  const id = stripProviderPrefix(modelId).toLowerCase()
  return id === DEFAULT_IMAGE_MODEL_ID || IMAGE_MODEL_ALIASES.includes(id)
}

export function resolveImageBackendModel(modelId) {
  return isImageGenerationModel(modelId) ? DEFAULT_IMAGE_BACKEND_MODEL : stripProviderPrefix(modelId)
}
