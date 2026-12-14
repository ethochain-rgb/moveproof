// Provider-agnostic OpenAI-compatible chat completions client with tool calling.
// The provider is detected from the key's shape; LLM_BASE_URL and LLM_MODEL override it.
// The key is only sent as an Authorization header and is never logged or returned.
import "./env.js";
import { sleep } from "./util.js";

const KEY = (process.env.LLM_API_KEY || "").trim();
const PROVIDERS = {
  xai: { base: "https://api.x.ai/v1", models: ["grok-4.7", "grok-4.7-latest", "grok-4"] },
  openai: { base: "https://api.openai.com/v1", models: ["gpt-6.1-terra", "gpt-6-luna", "gpt-5-mini"] },
  gemini: { base: "https://generativelanguage.googleapis.com/v1beta/openai", models: ["gemini-3.8-flash", "gemini-3.5-flash", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemini-2.5-flash"] },
  custom: { base: "", models: [] },
};

function detect(k) {
  if (!k) return "none";
  if (k.startsWith("xai-")) return "xai";
  if (k.startsWith("AIza") || k.startsWith("AQ.")) return "gemini"; // Google AI Studio keys (classic AIza and newer AQ. format)
  if (k.startsWith("sk-")) return "openai";
  return process.env.LLM_BASE_URL ? "custom" : "unknown";
}

export const PROVIDER = process.env.LLM_BASE_URL ? (detect(KEY) === "none" ? "none" : "custom") : detect(KEY);
const BASE = (process.env.LLM_BASE_URL || PROVIDERS[PROVIDER]?.base || "").replace(/\/$/, "");
let model = (process.env.LLM_MODEL || "").trim() || null;

export function llmInfo() {
  return { configured: Boolean(KEY && BASE), provider: PROVIDER, model };
}

// Candidate models: LLM_MODEL alone, or the provider's preferred models that this key can see.
// If a model's quota runs out (HTTP 429 RESOURCE_EXHAUSTED or insufficient_quota), the next one is used.
let candidates = null;
const exhausted = new Map(); // model -> until timestamp
export async function resolveModel() {
  if (!KEY || !BASE) throw new Error("No LLM key configured (set LLM_API_KEY)");
  if (!candidates) {
    if (model) candidates = [model];
    else {
      const prefs = PROVIDERS[PROVIDER]?.models || [];
      let ids = null;
      try {
        const res = await fetch(BASE + "/models", { headers: { authorization: "Bearer " + KEY }, signal: AbortSignal.timeout(10_000) });
        if (res.ok) ids = ((await res.json()).data || []).map((m) => String(m.id).replace(/^models\//, ""));
      } catch {}
      candidates = ids ? prefs.filter((p) => ids.includes(p)) : prefs.slice();
      if (!candidates.length && ids?.length) candidates = [ids[0]];
      if (!candidates.length) throw new Error("Set LLM_MODEL for this provider");
    }
  }
  const now = Date.now();
  const m = candidates.find((c) => !(exhausted.get(c) > now)) || candidates[0];
  model = m;
  return m;
}

export async function chat({ messages, tools, toolChoice = "auto" }) {
  let last;
  for (let attempt = 0; attempt < 5; attempt++) {
    const m = await resolveModel();
    const body = { model: m, messages, tools, tool_choice: toolChoice };
    // Lower reasoning effort keeps each planning turn fast; override with LLM_REASONING_EFFORT (or "off").
    const effort = (process.env.LLM_REASONING_EFFORT || (PROVIDER === "gemini" || PROVIDER === "openai" ? "low" : "")).trim();
    if (effort && effort !== "off") body.reasoning_effort = effort;
    const t0 = Date.now();
    let res;
    try {
      res = await fetch(BASE + "/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) { last = new Error("LLM request failed: " + e.name); await sleep(1500 * (attempt + 1)); continue; }
    if (res.status === 429 || res.status >= 500) {
      const txt = await res.text().catch(() => "");
      if (res.status === 429 && /RESOURCE_EXHAUSTED|insufficient_quota|per day|quota/i.test(txt)) {
        exhausted.set(m, Date.now() + 3_600_000);
        last = new Error("LLM quota exhausted for " + m);
        if (candidates.some((c) => !(exhausted.get(c) > Date.now()))) continue;
        throw new Error("LLM quota exhausted for every available model; try later or use a paid key");
      }
      last = new Error("LLM HTTP " + res.status);
      await sleep(2500 * (attempt + 1));
      continue;
    }
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (Array.isArray(j) ? j[0]?.error?.message : j.error?.message) || "";
      throw new Error("LLM HTTP " + res.status + ": " + msg.split(KEY).join("[key]").slice(0, 200));
    }
    return { message: j.choices?.[0]?.message || { role: "assistant", content: "" }, usage: j.usage || null, ms: Date.now() - t0, model: m };
  }
  throw last;
}
