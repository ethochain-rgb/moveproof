// Solana mainnet JSON-RPC with public fallbacks. Read only: no wallet, no signing, no keys.
import "./env.js";
import { sleep } from "./util.js";

const ENDPOINTS = [
  process.env.SOLANA_RPC_URL?.trim(),
  "https://api.mainnet-beta.solana.com",
  "https://solana-rpc.publicnode.com",
].filter(Boolean).filter((u, i, a) => a.indexOf(u) === i);

export const RPC_CUSTOM = Boolean(process.env.SOLANA_RPC_URL?.trim());

export async function rpc(method, params, log) {
  let lastErr;
  const t0 = Date.now();
  for (const url of ENDPOINTS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(12_000),
        });
        if (res.status === 429 || res.status >= 500) { lastErr = new Error("RPC " + res.status); await sleep(600 * (attempt + 1)); continue; }
        const j = await res.json();
        if (j.error) { lastErr = new Error(j.error.message || "RPC error"); break; }
        const host = RPC_CUSTOM && url === ENDPOINTS[0] ? "custom RPC" : new URL(url).host;
        log?.push({ api: "solana", endpoint: method + " · " + host, status: 200, cache: false, ms: Date.now() - t0 });
        return j.result;
      } catch (e) { lastErr = e; }
    }
  }
  log?.push({ api: "solana", endpoint: method, status: "error", cache: false, ms: Date.now() - t0 });
  throw lastErr || new Error("No Solana RPC endpoint answered");
}
