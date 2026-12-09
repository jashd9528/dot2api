/** Shared error helpers for upstream routing failures. */

/** magpie says: "... no provider ... serves that model now (nearest now: a, b, c)". */
export function extractNearest(message) {
  if (typeof message !== "string") return [];
  const match = message.match(/nearest now:\s*([^)]+)/i);
  if (!match) return [];
  return match[1]
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s.includes("/"));
}

export function isUnavailable(message) {
  if (typeof message !== "string") return false;
  return /nearest now:/i.test(message) || /no longer serves/i.test(message) || /modelNotFound/i.test(message);
}

const FAMILIES = {
  gpt: "gpt",
  codex: "gpt",
  o: "gpt",
  fable: "claude",
  sonnet: "claude",
  opus: "claude",
  haiku: "claude",
};

export function familyOf(slug) {
  const base = String(slug ?? "").split("/").pop() ?? "";
  const first = base.toLowerCase().split(/[-_.]/)[0];
  return FAMILIES[first] ?? first;
}

/** A reroute must stay inside the same model family (never serve GLM for a GPT request). */
export function sameFamily(a, b) {
  const fa = familyOf(a);
  const fb = familyOf(b);
  return Boolean(fa) && fa === fb;
}