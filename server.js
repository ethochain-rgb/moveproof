// MoveProof server: the web app, the agent endpoint (Server-Sent Events) and watch rechecks.
// The CoinGecko and LLM keys stay on this server.
import "./src/env.js";
import path from "node:path";
import express from "express";
import { ROOT } from "./src/env.js";
import { MODE } from "./src/cg.js";
import { RPC_CUSTOM } from "./src/rpc.js";
import { llmInfo, resolveModel } from "./src/llm.js";
import { newRun, runAgent, recheck } from "./src/agent.js";
import { runTool, TOOLS } from "./src/tools.js";

const PORT = Number(process.env.PORT || 3000);
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "20kb" }));
app.use((req, res, next) => { if (req.path.startsWith("/api/")) res.set("cache-control", "no-store"); next(); });

const runs = new Map();
const keep = (run) => { if (runs.size > 100) runs.delete(runs.keys().next().value); runs.set(run.id, run); };

// Simple per-IP limit so a public deploy cannot burn the model budget.
const hits = new Map();
const LIMIT = Number(process.env.MOVEPROOF_ASKS_PER_10MIN || 8);
function allowed(ip) {
  const now = Date.now();
  const h = (hits.get(ip) || []).filter((t) => now - t < 600_000);
  if (h.length >= LIMIT) return false;
  h.push(now); hits.set(ip, h); return true;
}

app.get("/healthz", (req, res) => res.json({ ok: true }));
app.get("/api/config", async (req, res) => {
  const info = llmInfo();
  if (info.configured && !info.model) { try { info.model = await resolveModel(); } catch {} }
  res.json({ coingeckoMode: MODE, solanaRpc: RPC_CUSTOM ? "custom" : "public mainnet", llm: { configured: info.configured, provider: info.provider, model: info.model }, tools: Object.keys(TOOLS) });
});

// Live chips for the example questions, taken from what is trending right now.
let chips = null;
app.get("/api/suggest", async (req, res) => {
  try {
    if (!chips || Date.now() - chips.t > 300_000) {
      const r = await runTool("list_movers", { source: "trending_1h", min_reserve_usd: 50000, limit: 6 }, []);
      chips = { t: Date.now(), symbols: [...new Set(r.pools.map((p) => p.base_symbol).filter(Boolean))].slice(0, 3) };
    }
    res.json(chips);
  } catch (e) { res.json({ symbols: [] }); }
});

// GET /api/ask?q=... streams agent events as Server-Sent Events.
app.get("/api/ask", async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 300);
  if (!q) return res.status(400).json({ error: "Ask a question" });
  if (!llmInfo().configured) return res.status(503).json({ error: "No LLM key configured on this server (LLM_API_KEY)" });
  if (MODE === "none") return res.status(503).json({ error: "No CoinGecko API key configured on this server" });
  if (!allowed(req.ip)) return res.status(429).json({ error: "Too many questions, try again in a few minutes" });
  res.set({ "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
  res.flushHeaders();
  const run = newRun(q);
  keep(run);
  const send = (ev) => res.write("data: " + JSON.stringify(ev) + "\n\n");
  send({ type: "run", id: run.id, question: q });
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  await runAgent(run, send);
  clearInterval(ping);
  console.log("[" + new Date().toISOString() + "] run " + run.id + " " + run.status + " tools=" + run.stats.tool_calls + " turns=" + run.stats.llm_turns + " ms=" + run.stats.total_ms + " selfcheck_first=" + run.selfcheck.first_issues);
  res.end();
});

app.get("/api/run/:id", (req, res) => {
  const run = runs.get(req.params.id);
  if (!run) return res.status(404).json({ error: "Run not found (runs are kept in memory)" });
  res.json({ id: run.id, question: run.question, status: run.status, brief: run.brief, stats: run.stats, selfcheck: run.selfcheck, calls: run.calls,
    trace: run.trace.map(({ key, ...t }) => t) });
});

// Watch mode: re-fetch the evidence behind a brief and flag claims whose value changed.
app.post("/api/recheck/:id", async (req, res) => {
  const run = runs.get(req.params.id);
  if (!run || !run.brief) return res.status(404).json({ error: "Run not found" });
  try { res.json(await recheck(run, Number(req.body?.threshold_pct) || 5)); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

app.use(express.static(path.join(ROOT, "public"), { maxAge: "5m" }));
app.listen(PORT, () => console.log("MoveProof on :" + PORT + " · CoinGecko " + MODE + " · LLM " + (llmInfo().configured ? llmInfo().provider : "not configured")));
