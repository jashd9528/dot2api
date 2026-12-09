import crypto from "node:crypto";

export function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString("hex")}`;
}

export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") parts.push(part);
    else if (typeof part.text === "string") parts.push(part.text);
    else if (typeof part.input_text === "string") parts.push(part.input_text);
    else if (typeof part.output_text === "string") parts.push(part.output_text);
    else if (part.type === "image_url") parts.push("[image omitted]");
  }
  return parts.join("");
}

const ROLE_LABEL = {
  user: "user",
  assistant: "assistant",
  system: "system",
  developer: "developer",
  tool: "tool",
};

/** Normalizes an OpenAI Responses `input` value into a transcript + inline system text. */
export function parseResponsesInput(input, instructions) {
  const turns = [];
  const systemParts = [];
  if (typeof instructions === "string" && instructions.trim()) systemParts.push(instructions.trim());

  if (typeof input === "string") {
    turns.push({ role: "user", text: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      if (typeof item === "string") {
        turns.push({ role: "user", text: item });
        continue;
      }
      const role = item.role ?? (item.type === "message" ? "user" : item.type);
      if (role === "system" || role === "developer") {
        const text = textFromContent(item.content ?? item.text);
        if (text.trim()) systemParts.push(text.trim());
        continue;
      }
      if (item.type === "function_call_output") {
        turns.push({ role: "tool", text: `tool result: ${textFromContent(item.output ?? item.content)}` });
        continue;
      }
      if (item.type === "input_text" || item.type === "output_text" || item.type === "text") {
        turns.push({ role: "user", text: textFromContent([item]) });
        continue;
      }
      const text = textFromContent(item.content ?? item.text);
      if (text.trim()) turns.push({ role: ROLE_LABEL[role] ?? "user", text });
    }
  } else if (input && typeof input === "object") {
    const text = textFromContent(input.content ?? input.text);
    if (text.trim()) turns.push({ role: input.role ?? "user", text });
  }

  return { turns, systemText: systemParts.join("\n\n") };
}

export function parseChatMessages(messages, maxChars) {
  const turns = [];
  const systemParts = [];
  for (const message of messages ?? []) {
    if (!message) continue;
    const role = message.role ?? "user";
    const text = textFromContent(message.content);
    if (role === "system" || role === "developer") {
      if (text.trim()) systemParts.push(text.trim());
      continue;
    }
    if (role === "tool" || role === "function") {
      turns.push({ role: "tool", text: `${message.name ?? "tool"}: ${text}` });
      continue;
    }
    if (!text.trim()) continue;
    turns.push({ role: role === "assistant" ? "assistant" : "user", text });
  }
  return { turns, systemText: trimTranscript(systemParts.join("\n\n"), maxChars), systemParts };
}

export function trimTranscript(text, maxChars = 240000) {
  if (!text || text.length <= maxChars) return text;
  return "…[trimmed]…\n" + text.slice(text.length - maxChars);
}

/**
 * Renders prior turns as a plain transcript. The final user message stays last so
 * the model treats it as the current request.
 */
export function buildTurnText(turns, { maxChars = 240000, emptyFallback = "" } = {}) {
  const normalized = turns.filter((t) => t && typeof t.text === "string" && t.text.trim().length > 0);
  if (!normalized.length) return emptyFallback;
  if (normalized.length === 1 && normalized[0].role === "user") return normalized[0].text;

  const blocks = [];
  for (const turn of normalized) {
    if (turn.role === "system" || turn.role === "developer") continue;
    if (turn.role === "tool") {
      blocks.push(`[tool result]\n${turn.text}`);
      continue;
    }
    blocks.push(`${turn.role}: ${turn.text}`);
  }
  blocks.push("assistant:");
  return trimTranscript(blocks.join("\n\n"), maxChars);
}

export function lastUserText(turns) {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "user") return turns[i].text;
  }
  return "";
}

export function usageFromCodex(tokenUsage) {
  const total = tokenUsage?.total ?? tokenUsage ?? {};
  const inputTokens = Number(total.inputTokens ?? 0);
  const outputTokens = Number(total.outputTokens ?? 0);
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: Number(total.cachedInputTokens ?? 0) },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: Number(total.reasoningOutputTokens ?? 0) },
    total_tokens: Number(total.totalTokens ?? inputTokens + outputTokens),
  };
}

export function sseWrite(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

export function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

export function openaiError(res, status, message, { type = "invalid_request_error", code = null, extra = {}, headers = {} } = {}) {
  sendJson(res, status, { error: { message, type, code, param: null, ...extra } }, headers);
}

/** Maps a codex error notification to an OpenAI-shaped error. */
export function codexErrorToOpenAI(err) {
  const info = err?.codexErrorInfo;
  const message = err?.message ?? "unknown upstream error";
  if (typeof info === "string" && /usageLimit|rateLimit|quota/i.test(info)) {
    return { status: 429, body: { message, type: "rate_limit_error", code: info } };
  }
  if (typeof info === "string" && /modelNotFound|notFound/i.test(info)) {
    return { status: 404, body: { message, type: "invalid_request_error", code: info } };
  }
  if (/context|too long/i.test(message)) {
    return { status: 400, body: { message, type: "invalid_request_error", code: "context_length_exceeded" } };
  }
  return { status: 502, body: { message, type: "upstream_error", code: info ?? null } };
}