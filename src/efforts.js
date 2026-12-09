/**
 * Reasoning-effort ladder.
 *
 * The codex backend accepts free-form strings and (verified on 0.173) records
 * them verbatim: low / high / xhigh / max / ultra all round-trip through
 * thread/read unchanged. So the proxy passes the client value through and only
 * clamps when the selected model does not advertise that level.
 */
export const EFFORT_LADDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

const SYNONYMS = new Map(
  Object.entries({
    none: "minimal",
    off: "minimal",
    min: "minimal",
    minimal: "minimal",
    lowest: "minimal",
    light: "low",
    low: "low",
    quick: "low",
    mid: "medium",
    med: "medium",
    normal: "medium",
    medium: "medium",
    default: "medium",
    high: "high",
    higher: "high",
    heavy: "high",
    intense: "high",
    deep: "high",
    xhigh: "xhigh",
    "x-high": "xhigh",
    "extra-high": "xhigh",
    "very-high": "xhigh",
    extreme: "xhigh",
    highest: "xhigh",
    max: "max",
    maximum: "max",
    ultra: "ultra",
    "ultra-high": "ultra",
    insane: "ultra",
  }),
);

export function normalizeEffort(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const key = String(raw).trim().toLowerCase().replace(/[\s_]+/g, "-");
  return SYNONYMS.get(key) ?? (EFFORT_LADDER.includes(key) ? key : key);
}

export function sortEfforts(list = []) {
  return [...new Set(list.map((e) => normalizeEffort(e)).filter(Boolean))].sort(
    (a, b) => rank(a) - rank(b),
  );
}

function rank(effort) {
  const idx = EFFORT_LADDER.indexOf(effort);
  return idx === -1 ? EFFORT_LADDER.length : idx;
}

/** Nearest supported level; ties prefer the cheaper level. */
export function clampEffort(requested, supported = [], fallback = null) {
  const wanted = normalizeEffort(requested);
  if (!wanted) return { effort: fallback ?? null, requested: null, clamped: false, supported: sortEfforts(supported) };
  const pool = sortEfforts(supported);
  if (!pool.length) return { effort: wanted, requested: requested ?? null, clamped: false, supported: pool };
  if (pool.includes(wanted)) return { effort: wanted, requested: requested ?? null, clamped: false, supported: pool };

  const target = rank(wanted);
  let best = pool[0];
  let bestScore = Infinity;
  for (const candidate of pool) {
    const distance = Math.abs(rank(candidate) - target);
    const score = distance * 10 + (rank(candidate) > target ? 1 : 0); // tie -> cheaper
    if (score < bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return { effort: best, requested: requested ?? null, clamped: true, supported: pool };
}