// The agent loop: the model plans, calls tools, submits a brief, and the self-check verifies every
// number against the raw tool results. Failed checks go back to the model to fix, up to MAX_REVISIONS times.
import { chat } from "./llm.js";
import { TOOLS, toolSpecs, runTool } from "./tools.js";
import { checkBrief, resolveRef, same } from "./verify.js";

const MAX_TURNS = 14;
const MAX_TOOL_CALLS = 18;
const MAX_REVISIONS = 2;

const SYSTEM = [
  "You are MoveProof, a research agent for Solana onchain markets. You answer questions like 'why did this token move?', 'what is moving right now and is it real?' or 'is this move broad or one pool?'.",
  "You work only from tool results. Tools call the CoinGecko onchain API and Solana RPC. Never use outside knowledge for any number.",
  "Plan, then call tools. Call independent tools in parallel. For a 'why did it move' question gather, at minimum: pool_snapshot, price_path, trade_flow, token_pools and chain_activity for the main pool, plus market_backdrop. Add token_context for categories. If the user gives a name or symbol, use find_pools first and pick the pool with the most liquidity. For 'what is moving' questions use list_movers, then investigate the top 2 or 3 pools with real liquidity (reserve above 50000 USD) in less depth.",
  "Each tool result carries an id like c4. When you finish, call submit_brief. Every number you write in headline, answer or claims must be a claim with value copied exactly from the tool result and ref set to the call id and field path, for example c4.largest_rise.pct or c2.pools[0].reserve_usd. Write numbers in sentences exactly as in the data (you may add a % sign or $). Do not round, do not compute new numbers, do not write approximate numbers like 1.2M.",
  "Explain the move with evidence: size and timing (price_path), whether volume backed it (volume_multiple, volume_h1_to_reserve_pct), who drove it (trade_flow buy share, top wallet shares, unique wallets), breadth across pools (token_pools), on-chain activity (chain_activity), and whether SOL or the market moved too (market_backdrop). Pick one verdict.",
  "Be efficient: never repeat a call with the same arguments, call token_context at most once per token, and stay under 12 tool calls in total.",
  "This is evidence, not advice: never say buy, sell, hold, or predict prices. Never output wallet addresses. Keep the answer short and plain. Aim for 6 to 12 claims. List 1 to 3 honest limits, such as partial trade coverage.",
].join("\n");

export function newRun(question) {
  return { id: Math.random().toString(36).slice(2, 10), question, t0: Date.now(), results: {}, trace: [], calls: [], events: [],
    stats: { llm_turns: 0, llm_ms: 0, tool_calls: 0, tool_ms: 0, coingecko_calls: 0, solana_calls: 0, tokens_in: 0, tokens_out: 0 },
    selfcheck: { submissions: 0, first_issues: null, caught: 0, issues_log: [] }, brief: null, status: "running" };
}

async function execTool(run, name, args, emit) {
  const key = name + JSON.stringify(args);
  const dup = run.trace.find((x) => x.key === key && x.status === "ok");
  if (dup) return JSON.stringify({ id: dup.id, note: "Same call as " + dup.id + ", reuse that result", ...dup.result });
  const id = "c" + (run.trace.length + 1);
  const entry = { id, key, tool: name, args, status: "running", ms: 0, calls: [] };
  run.trace.push(entry);
  emit("tool_start", { id, tool: name, args });
  const t0 = Date.now();
  try {
    if (run.stats.tool_calls >= MAX_TOOL_CALLS) throw new Error("tool budget reached, submit the brief now");
    run.stats.tool_calls++;
    const result = await runTool(name, args, entry.calls);
    run.results[id] = result;
    entry.status = "ok";
    entry.result = result;
    return JSON.stringify({ id, ...result });
  } catch (e) {
    entry.status = "error";
    entry.error = e.message;
    return JSON.stringify({ id, error: e.message });
  } finally {
    entry.ms = Date.now() - t0;
    run.stats.tool_ms += entry.ms;
    for (const c of entry.calls) { run.calls.push({ ...c, by: id }); if (c.api === "solana") run.stats.solana_calls++; else run.stats.coingecko_calls++; }
    emit("tool_end", { id, tool: name, status: entry.status, ms: entry.ms, error: entry.error, result: entry.result, calls: entry.calls });
  }
}

export async function runAgent(run, emitRaw = () => {}) {
  const emit = (type, data) => { const ev = { type, t: Date.now() - run.t0, ...data }; run.events.push(ev); emitRaw(ev); };
  const messages = [{ role: "system", content: SYSTEM }, { role: "user", content: run.question + "\n\n(Current time: " + new Date().toISOString().slice(0, 16) + " UTC)" }];
  const tools = toolSpecs();
  let nudged = false;
  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      emit("thinking", { turn: turn + 1 });
      const r = await chat({ messages, tools });
      run.stats.llm_turns++; run.stats.llm_ms += r.ms; run.model = r.model; run.models = [...new Set([...(run.models || []), r.model])];
      run.stats.tokens_in += r.usage?.prompt_tokens || 0; run.stats.tokens_out += r.usage?.completion_tokens || 0;
      const msg = r.message;
      messages.push(msg);
      const calls = msg.tool_calls || [];
      if (msg.content && typeof msg.content === "string" && msg.content.trim()) emit("note", { text: msg.content.trim().slice(0, 600) });
      if (!calls.length) {
        if (nudged) throw new Error("The model stopped without submitting a brief");
        nudged = true;
        messages.push({ role: "user", content: "Call submit_brief now with your evidence brief." });
        continue;
      }
      const parse = (c) => { try { return JSON.parse(c.function.arguments || "{}"); } catch { return {}; } };
      const work = calls.filter((c) => c.function?.name !== "submit_brief");
      const outs = await Promise.all(work.map((c) => execTool(run, c.function.name, parse(c), emit)));
      work.forEach((c, i) => messages.push({ role: "tool", tool_call_id: c.id, content: outs[i] }));
      const sub = calls.find((c) => c.function?.name === "submit_brief");
      if (!sub) continue;
      const brief = parse(sub);
      run.selfcheck.submissions++;
      const chk = checkBrief(brief, run.results);
      if (run.selfcheck.first_issues === null) run.selfcheck.first_issues = chk.issues.length;
      run.selfcheck.issues_log.push(chk.issues);
      emit("selfcheck", { submission: run.selfcheck.submissions, ok: chk.ok, issues: chk.issues, claims: chk.claims.length });
      if (chk.ok || run.selfcheck.submissions > MAX_REVISIONS) {
        run.brief = { ...brief, claims: chk.claims, unresolved: chk.issues };
        run.selfcheck.caught = run.selfcheck.first_issues - chk.issues.length;
        messages.push({ role: "tool", tool_call_id: sub.id, content: JSON.stringify({ accepted: true }) });
        break;
      }
      messages.push({ role: "tool", tool_call_id: sub.id, content: JSON.stringify({ accepted: false, self_check_failed: chk.issues,
        instruction: "Fix every issue: copy the exact value from the referenced field, fix the ref, or remove the number. Then call submit_brief again." }) });
    }
    if (!run.brief) throw new Error("No brief was submitted within the turn budget");
    run.status = "done";
  } catch (e) {
    run.status = "error";
    run.error = e.message;
    emit("error", { message: e.message });
  }
  run.stats.total_ms = Date.now() - run.t0;
  emit("done", { status: run.status, brief: run.brief, stats: run.stats, selfcheck: run.selfcheck, model: run.model });
  return run;
}

// Watch mode: re-run every tool call a brief cites, without the model, and flag claims whose value moved.
export async function recheck(run, thresholdPct = 5) {
  const ids = [...new Set((run.brief?.claims || []).map((c) => String(c.ref).split(/[.[]/)[0]))].filter((id) => run.results[id]);
  const fresh = {}; const log = [];
  await Promise.all(ids.map(async (id) => {
    const e = run.trace.find((x) => x.id === id);
    try { fresh[id] = await TOOLS[e.tool].run(e.args, log); } catch (err) { fresh[id] = { error: err.message }; }
  }));
  const rows = (run.brief?.claims || []).map((c) => {
    const now = resolveRef(fresh, c.ref);
    const then = c.data;
    if (!now.ok || typeof now.value !== "number") return { ref: c.ref, text: c.text, then, now: null, flag: "unavailable" };
    const d = typeof then === "number" && then !== 0 ? (100 * (now.value - then)) / Math.abs(then) : null;
    const flag = same(now.value, then) ? "same" : d !== null && Math.abs(d) >= thresholdPct ? "changed" : "drift";
    return { ref: c.ref, text: c.text, then, now: now.value, delta_pct: d === null ? null : Math.round(d * 10) / 10, flag };
  });
  return { at: new Date().toISOString(), threshold_pct: thresholdPct, calls: log, changed: rows.filter((r) => r.flag === "changed").length, rows };
}
