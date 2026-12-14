// CoinGecko API client. The key is only ever sent from the server as a request header.
// It is never logged, never returned by any route and never sent to the browser.
import "./env.js";
import { sleep } from "./util.js";

const PRO = (process.env.COINGECKO_API_KEY || process.env.CG_PRO_API_KEY || "").trim();
const DEMO = (process.env.COINGECKO_DEMO_API_KEY || "").trim();
export const MODE = PRO ? "pro" : DEMO ? "demo" : "none";

const BASE = MODE === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
const HEADERS = { accept: "application/json", "user-agent": "MoveProof/0.1" };
if (PRO) HEADERS["x-cg-pro-api-key"] = PRO;
else if (DEMO) HEADERS["x-cg-demo-api-key"] = DEMO;

const TIMEOUT_MS = 15_000;
const CONCURRENCY = Number(process.env.MOVEPROOF_CG_CONCURRENCY || 4);
const MAX_CACHE = 2000;

let active = 0;
const queue = [];
async function gate(fn) {
  if (active >= CONCURRENCY) await new Promise((r) => queue.push(r));
  active++;
  try { return await fn(); } finally { active--; queue.shift()?.(); }
}

const cache = new Map();
const inflight = new Map();

// Endpoint as a template for the API calls panel.
export function templ(path) {
  return path.split("?")[0]
    .replace(/pools\/[1-9A-HJ-NP-Za-km-z]{32,44}/, "pools/{pool}")
    .replace(/tokens\/[1-9A-HJ-NP-Za-km-z]{32,44}/, "tokens/{token}");
}

export class CgError extends Error {
  constructor(status, endpoint) { super("CoinGecko API " + status + " on " + endpoint); this.status = status; }
}

// GET a CoinGecko path (starting with /onchain or /coins). log receives { api, endpoint, status, cache, ms }.
export async function cg(path, log, { ttl = 30_000 } = {}) {
  if (MODE === "none") throw new CgError("no-key", templ(path));
  const url = BASE + path;
  const endpoint = templ(path);
  const hit = cache.get(url);
  if (ttl > 0 && hit && Date.now() - hit.t < ttl) {
    log?.push({ api: "coingecko", endpoint, status: 200, cache: true, ms: 0 });
    return hit.body;
  }
  if (inflight.has(url)) {
    const body = await inflight.get(url);
    log?.push({ api: "coingecko", endpoint, status: 200, cache: true, ms: 0 });
    return body;
  }
  const p = gate(async () => {
    const t0 = Date.now();
    let lastStatus = "timeout";
    for (let attempt = 0; attempt < 3; attempt++) {
      let res;
      try {
        res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch {
        lastStatus = "timeout";
        await sleep(400 * (attempt + 1));
        continue;
      }
      lastStatus = res.status;
      if (res.status === 429 || res.status >= 500) { await sleep(1500 * (attempt + 1)); continue; }
      if (!res.ok) { log?.push({ api: "coingecko", endpoint, status: res.status, cache: false, ms: Date.now() - t0 }); throw new CgError(res.status, endpoint); }
      const body = await res.json();
      log?.push({ api: "coingecko", endpoint, status: res.status, cache: false, ms: Date.now() - t0 });
      if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
      cache.set(url, { t: Date.now(), body });
      return body;
    }
    log?.push({ api: "coingecko", endpoint, status: lastStatus, cache: false, ms: Date.now() - t0 });
    throw new CgError(lastStatus, endpoint);
  });
  inflight.set(url, p);
  try { return await p; } finally { inflight.delete(url); }
}
