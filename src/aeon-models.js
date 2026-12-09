import { DEFAULT_MODELS, VALID_EFFORTS } from "../vendor/codex-aeon/lib/constants.mjs";

export { VALID_EFFORTS };

export function modelDefaults(id) {
  return DEFAULT_MODELS.find((m) => m.id === id) ?? null;
}

export function allDefaults() {
  return DEFAULT_MODELS;
}