// The agent's tools. Each one calls CoinGecko or Solana RPC and returns a compact JSON result
// with numbers already rounded, so the model can cite them exactly and the self-check can verify them.
import { cg } from "./cg.js";
import { rpc } from "./rpc.js";
import { num, rnd, median, isSolanaAddress } from "./util.js";

const NET = "/onchain/networks/solana";
const WSOL = "So11111111111111111111111111111111111111112";
const addrOf = (id) => (typeof id === "string" ? id.replace(/^solana_/, "") : null);

function pct(a) {
  const p = a.price_change_percentage || {};
  return { m5: rnd(num(p.m5)), m15: rnd(num(p.m15)), h1: rnd(num(p.h1)), h6: rnd(num(p.h6)), h24: rnd(num(p.h24)) };
}
function poolRow(p, symbols) {
  const a = p.attributes;
  const base = addrOf(p.relationships?.base_token?.data?.id);
  return {
    pool: a.address,
    name: a.name,
    dex: p.relationships?.dex?.data?.id || null,
    base_token: base,
    base_symbol: symbols?.get(base) || null,
    reserve_usd: rnd(num(a.reserve_in_usd), 0),
    volume_usd_h1: rnd(num(a.volume_usd?.h1), 0),
    volume_usd_h24: rnd(num(a.volume_usd?.h24), 0),
    price_change_pct: pct(a),
    pool_age_hours: a.pool_created_at ? rnd((Date.now() - Date.parse(a.pool_created_at)) / 3.6e6, 1) : null,
  };
}
function symbolsOf(body) {
  const m = new Map();
  for (const x of body.included || []) if (x.type === "token") m.set(x.attributes.address, x.attributes.symbol);
  return m;
}
function needAddr(v, what) {
  if (!isSolanaAddress(v)) { const e = new Error(what + " must be a Solana address"); e.bad = true; throw e; }
  return v;
}

export const TOOLS = {
  list_movers: {
    description: "List Solana pools that are moving now. source: trending_5m, trending_1h, trending_24h (CoinGecko trending), gainers_1h or losers_1h (megafilter by 1h price change), or new (newest pools). Filters out pools under min_reserve_usd.",
    parameters: { type: "object", properties: {
      source: { type: "string", enum: ["trending_5m", "trending_1h", "trending_24h", "gainers_1h", "losers_1h", "new"] },
      min_reserve_usd: { type: "number", description: "Default 20000" },
      limit: { type: "integer", description: "Default 8, max 12" } }, required: ["source"] },
    async run({ source, min_reserve_usd = 20000, limit = 8 }, log) {
      let path;
      if (source.startsWith("trending_")) path = NET + "/trending_pools?include=base_token&duration=" + source.split("_")[1];
      else if (source === "new") path = NET + "/new_pools?include=base_token";
      else path = "/onchain/pools/megafilter?networks=solana&include=base_token&reserve_in_usd_min=" + Math.round(min_reserve_usd) + "&sort=h1_price_change_percentage_" + (source === "gainers_1h" ? "desc" : "asc");
      const body = await cg(path, log);
      const syms = symbolsOf(body);
      const rows = (body.data || []).map((p) => poolRow(p, syms)).filter((r) => (r.reserve_usd || 0) >= min_reserve_usd);
      return { source, min_reserve_usd, pools: rows.slice(0, Math.min(12, limit)) };
    },
  },

  find_pools: {
    description: "Search Solana pools by token name, symbol or address. Returns the top pools with liquidity, volume and price change.",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    async run({ query }, log) {
      const body = await cg("/onchain/search/pools?network=solana&include=base_token&query=" + encodeURIComponent(String(query).slice(0, 60)), log);
      const syms = symbolsOf(body);
      return { query, pools: (body.data || []).slice(0, 8).map((p) => poolRow(p, syms)) };
    },
  },

  pool_snapshot: {
    description: "Current state of one pool: price, price change m5 to h24, volume, buys and sells, buyers and sellers per window, liquidity, FDV, locked liquidity.",
    parameters: { type: "object", properties: { pool: { type: "string", description: "Pool address" } }, required: ["pool"] },
    async run({ pool }, log) {
      needAddr(pool, "pool");
      const body = await cg(NET + "/pools/" + pool + "?include=base_token,quote_token", log);
      const p = body.data, a = p.attributes, syms = symbolsOf(body);
      const tx = {};
      for (const w of ["m5", "m15", "h1", "h6", "h24"]) {
        const t = a.transactions?.[w] || {};
        tx[w] = { buys: t.buys ?? null, sells: t.sells ?? null, buyers: t.buyers ?? null, sellers: t.sellers ?? null,
          buy_share_pct: t.buys + t.sells > 0 ? rnd((100 * t.buys) / (t.buys + t.sells), 1) : null };
      }
      const vol = {};
      for (const w of ["m5", "m15", "h1", "h6", "h24"]) vol[w] = rnd(num(a.volume_usd?.[w]), 0);
      const row = poolRow(p, syms);
      return {
        pool, name: a.name, dex: row.dex, base_token: row.base_token, base_symbol: row.base_symbol,
        quote_token: addrOf(p.relationships?.quote_token?.data?.id),
        price_usd: num(a.base_token_price_usd) ? Number(Number(a.base_token_price_usd).toPrecision(5)) : null,
        price_change_pct: row.price_change_pct, volume_usd: vol, transactions: tx,
        reserve_usd: row.reserve_usd, fdv_usd: rnd(num(a.fdv_usd), 0), market_cap_usd: rnd(num(a.market_cap_usd), 0),
        locked_liquidity_pct: rnd(num(a.locked_liquidity_percentage), 1), pool_age_hours: row.pool_age_hours,
        volume_h1_to_reserve_pct: row.reserve_usd ? rnd((100 * (vol.h1 || 0)) / row.reserve_usd, 1) : null,
      };
    },
  },

  price_path: {
    description: "Price path of one pool from CoinGecko OHLCV. Finds the largest rise and largest drop in the lookback, when they happened, and how volume during that move compares with the normal candle (volume_multiple).",
    parameters: { type: "object", properties: {
      pool: { type: "string" },
      timeframe: { type: "string", enum: ["minute", "hour"], description: "minute uses 5 minute candles; hour uses 1 hour candles" },
      lookback_hours: { type: "number", description: "minute: up to 12, hour: up to 72. Default 6 or 48." } }, required: ["pool", "timeframe"] },
    async run({ pool, timeframe, lookback_hours }, log) {
      needAddr(pool, "pool");
      const minute = timeframe !== "hour";
      const hrs = Math.max(1, Math.min(minute ? 12 : 72, Number(lookback_hours) || (minute ? 6 : 48)));
      const agg = minute ? 5 : 1;
      const lim = Math.ceil(minute ? (hrs * 60) / 5 : hrs);
      const body = await cg(NET + "/pools/" + pool + "/ohlcv/" + (minute ? "minute" : "hour") + "?aggregate=" + agg + "&limit=" + lim + "&currency=usd", log);
      const c = (body.data?.attributes?.ohlcv_list || []).map((x) => ({ t: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5] })).sort((a, b) => a.t - b.t);
      if (c.length < 3) return { pool, timeframe, candles: c.length, note: "Too few candles to measure a move" };
      const iso = (t) => new Date(t * 1000).toISOString().slice(0, 16) + "Z";
      // Largest rise: lowest low before the highest high after it. Largest drop: highest high before the lowest low.
      let rise = { pct: 0 }, drop = { pct: 0 }, lo = 0, hi = 0;
      for (let j = 1; j < c.length; j++) {
        if (c[j - 1].l < c[lo].l) lo = j - 1;
        if (c[j - 1].h > c[hi].h) hi = j - 1;
        const r = (c[j].h / c[lo].l - 1) * 100, d = (c[j].l / c[hi].h - 1) * 100;
        if (r > rise.pct) rise = { pct: r, i: lo, j };
        if (d < drop.pct) drop = { pct: d, i: hi, j };
      }
      const medV = median(c.map((x) => x.v));
      const win = (m) => {
        if (m.i === undefined) return null;
        const seg = c.slice(m.i, m.j + 1);
        const vol = seg.reduce((s, x) => s + x.v, 0);
        return { pct: rnd(m.pct), from: iso(c[m.i].t), to: iso(c[m.j].t + agg * (minute ? 60 : 3600)), candles: seg.length,
          volume_usd: rnd(vol, 0), volume_multiple: medV ? rnd(vol / seg.length / medV, 1) : null };
      };
      const first = c[0], last = c[c.length - 1];
      return {
        pool, timeframe: minute ? "5 minute candles" : "1 hour candles", candles: c.length, from: iso(first.t), to: iso(last.t),
        change_pct: rnd((last.c / first.o - 1) * 100), high_usd: Number(Math.max(...c.map((x) => x.h)).toPrecision(5)), low_usd: Number(Math.min(...c.map((x) => x.l)).toPrecision(5)),
        median_candle_volume_usd: rnd(medV, 0), largest_rise: win(rise), largest_drop: win(drop),
        last_candles: c.slice(-6).map((x) => ({ t: iso(x.t), close: Number(x.c.toPrecision(5)), volume_usd: rnd(x.v, 0) })),
      };
    },
  },

  trade_flow: {
    description: "Recent trades in one pool (CoinGecko returns up to 300 from the last 24h). Measures buys versus sells in USD, unique wallets, and how concentrated the flow is (share of volume from the top wallet and top 3 wallets). Wallets are anonymised.",
    parameters: { type: "object", properties: { pool: { type: "string" }, since_minutes: { type: "integer", description: "Default 60" } }, required: ["pool"] },
    async run({ pool, since_minutes = 60 }, log) {
      needAddr(pool, "pool");
      const body = await cg(NET + "/pools/" + pool + "/trades", log);
      const all = (body.data || []).map((t) => t.attributes);
      const cut = Date.now() - since_minutes * 60_000;
      const tr = all.filter((t) => Date.parse(t.block_timestamp) >= cut);
      const oldest = all.length ? Math.min(...all.map((t) => Date.parse(t.block_timestamp))) : null;
      const byW = new Map();
      let buyUsd = 0, sellUsd = 0, buys = 0, sells = 0, largest = 0;
      for (const t of tr) {
        const v = Number(t.volume_in_usd) || 0;
        if (t.kind === "buy") { buys++; buyUsd += v; } else { sells++; sellUsd += v; }
        largest = Math.max(largest, v);
        byW.set(t.tx_from_address, (byW.get(t.tx_from_address) || 0) + v);
      }
      const tot = buyUsd + sellUsd;
      const ws = [...byW.values()].sort((a, b) => b - a);
      return {
        pool, window_minutes: since_minutes, trades: tr.length, buys, sells,
        buy_usd: rnd(buyUsd, 0), sell_usd: rnd(sellUsd, 0), net_buy_usd: rnd(buyUsd - sellUsd, 0),
        buy_share_of_volume_pct: tot ? rnd((100 * buyUsd) / tot, 1) : null,
        unique_wallets: byW.size, top_wallet_share_pct: tot ? rnd((100 * (ws[0] || 0)) / tot, 1) : null,
        top3_wallets_share_pct: tot ? rnd((100 * ws.slice(0, 3).reduce((s, x) => s + x, 0)) / tot, 1) : null,
        largest_trade_usd: rnd(largest, 0),
        coverage_minutes: oldest ? rnd((Date.now() - oldest) / 60000, 0) : 0,
        coverage_note: oldest && oldest > cut ? "The latest 300 trades only reach back " + Math.round((Date.now() - oldest) / 60000) + " minutes, so the window is partial" : "full window",
      };
    },
  },

  token_pools: {
    description: "All main Solana pools for one token. Shows whether a move is broad (most pools moved the same way) or confined to one pool, and how volume is split across pools and DEXes.",
    parameters: { type: "object", properties: { token: { type: "string", description: "Token mint address" } }, required: ["token"] },
    async run({ token }, log) {
      needAddr(token, "token");
      const body = await cg(NET + "/tokens/" + token + "/pools?page=1", log);
      const rows = (body.data || []).map((p) => poolRow(p)).filter((r) => (r.reserve_usd || 0) >= 1000).slice(0, 10);
      const active = rows.filter((r) => (r.volume_usd_h1 || 0) > 0);
      const totalV = active.reduce((s, r) => s + r.volume_usd_h1, 0);
      const lead = active.slice().sort((a, b) => b.volume_usd_h1 - a.volume_usd_h1)[0];
      const sign = lead ? Math.sign(lead.price_change_pct.h1 || 0) : 0;
      const same = active.filter((r) => Math.sign(r.price_change_pct.h1 || 0) === sign && sign !== 0).length;
      return {
        token, pools_listed: rows.length, pools_with_volume_h1: active.length,
        pools_moving_same_way_h1: same,
        lead_pool: lead ? { pool: lead.pool, dex: lead.dex, h1_change_pct: lead.price_change_pct.h1, volume_share_h1_pct: totalV ? rnd((100 * lead.volume_usd_h1) / totalV, 1) : null } : null,
        total_volume_usd_h1: rnd(totalV, 0), total_reserve_usd: rnd(rows.reduce((s, r) => s + (r.reserve_usd || 0), 0), 0),
        dexes: [...new Set(rows.map((r) => r.dex))],
        pools: rows.map((r) => ({ pool: r.pool, dex: r.dex, name: r.name, reserve_usd: r.reserve_usd, volume_usd_h1: r.volume_usd_h1, h1_change_pct: r.price_change_pct.h1, h24_change_pct: r.price_change_pct.h24 })),
      };
    },
  },

  token_context: {
    description: "Context for one token: name, symbol, categories, short description, price, market cap or FDV, total liquidity and 24h volume. Use it for the narrative side of a move.",
    parameters: { type: "object", properties: { token: { type: "string" } }, required: ["token"] },
    async run({ token }, log) {
      needAddr(token, "token");
      const [t, info] = await Promise.all([
        cg(NET + "/tokens/" + token, log),
        cg(NET + "/tokens/" + token + "/info", log, { ttl: 600_000 }).catch(() => null),
      ]);
      const a = t.data.attributes, ia = info?.data?.attributes || {};
      return {
        token, name: a.name, symbol: a.symbol, coingecko_coin_id: a.coingecko_coin_id || null,
        price_usd: num(a.price_usd) ? Number(Number(a.price_usd).toPrecision(5)) : null,
        market_cap_usd: rnd(num(a.market_cap_usd), 0), fdv_usd: rnd(num(a.fdv_usd), 0),
        total_reserve_usd: rnd(num(a.total_reserve_in_usd), 0), volume_usd_h24: rnd(num(a.volume_usd?.h24), 0),
        categories: ia.categories || [], description: (ia.description || "").replace(/\s+/g, " ").slice(0, 280) || null,
      };
    },
  },

  market_backdrop: {
    description: "Market backdrop on Solana: SOL's own price change in its deepest pool, plus the onchain categories with the most 24h volume. Use it to tell a token-specific move from a market-wide one.",
    parameters: { type: "object", properties: {} },
    async run(_, log) {
      const [sp, cats] = await Promise.all([
        cg(NET + "/tokens/" + WSOL + "/pools?page=1", log, { ttl: 60_000 }),
        cg("/onchain/categories?sort=h24_volume_usd_desc&page=1", log, { ttl: 300_000 }),
      ]);
      const top = (sp.data || []).map((p) => poolRow(p)).sort((a, b) => (b.volume_usd_h24 || 0) - (a.volume_usd_h24 || 0))[0];
      return {
        sol: top ? { pool: top.pool, name: top.name, dex: top.dex, price_change_pct: top.price_change_pct } : null,
        top_categories_by_volume: (cats.data || []).slice(0, 6).map((c) => ({ id: c.id, name: c.attributes.name,
          volume_usd_h24: rnd(num(c.attributes.h24_volume_usd), 0), volume_change_pct_h24: rnd(num(c.attributes.volume_change_percentage?.h24), 1) })),
      };
    },
  },

  chain_activity: {
    description: "Solana RPC check of a pool account (getSignaturesForAddress, latest 1000). Gives on-chain transactions per minute (or at_least_tx_in_last_minute when the pool is so busy that 1000 signatures span under a minute), the failed share, and counts for the last 5 and 15 minutes when covered. Use it to confirm on chain that activity is real and to compare with CoinGecko's swap counts.",
    parameters: { type: "object", properties: { pool: { type: "string" } }, required: ["pool"] },
    async run({ pool }, log) {
      needAddr(pool, "pool");
      const sigs = await rpc("getSignaturesForAddress", [pool, { limit: 1000, commitment: "confirmed" }], log);
      const now = Date.now() / 1000;
      const timed = sigs.filter((s) => s.blockTime);
      const oldest = timed.length ? Math.min(...timed.map((s) => s.blockTime)) : null;
      const reach = oldest ? (now - oldest) / 60 : 0;
      const full = sigs.length < 1000;
      const inW = (m) => (full || reach >= m ? timed.filter((s) => s.blockTime >= now - m * 60).length : null);
      const failed = sigs.filter((s) => s.err).length;
      return {
        pool, source: "Solana RPC getSignaturesForAddress", signatures_fetched: sigs.length,
        reaches_back_minutes: rnd(reach, 1),
        // Block times have one second resolution, so a rate is only given when the sample spans at least a minute.
        tx_per_minute: reach >= 1 ? rnd(timed.length / reach, 1) : null,
        at_least_tx_in_last_minute: reach < 1 && !full ? sigs.length : null,
        failed_tx: failed, failed_share_pct: sigs.length ? rnd((100 * failed) / sigs.length, 1) : null,
        tx_last_5m: inW(5), tx_last_15m: inW(15),
        coverage_note: !full && reach < 5 ? "Very busy account: 1000 signatures cover only " + rnd(reach, 1) + " minutes" : "ok",
      };
    },
  },
};

export const SUBMIT = {
  description: "Submit the final evidence brief. Every number in headline, answer and claims must come from a tool result and be listed as a claim with its exact ref.",
  parameters: { type: "object", properties: {
    headline: { type: "string", description: "One plain sentence" },
    answer: { type: "string", description: "2 to 5 short sentences that answer the question" },
    verdict: { type: "string", enum: ["volume-backed move", "thin-liquidity move", "concentrated flow", "broad across pools", "market-wide move", "no clear driver", "overview"] },
    claims: { type: "array", items: { type: "object", properties: {
      text: { type: "string", description: "One sentence that states the value" },
      value: { type: "number", description: "The number exactly as it appears in the tool result" },
      ref: { type: "string", description: "Call id and field path, for example c3.largest_rise.pct or c1.pools[0].reserve_usd" } },
      required: ["text", "value", "ref"] } },
    limits: { type: "array", items: { type: "string" }, description: "What this evidence cannot show" } },
    required: ["headline", "answer", "verdict", "claims", "limits"] },
};

export function toolSpecs() {
  const specs = Object.entries(TOOLS).map(([name, t]) => ({ type: "function", function: { name, description: t.description, parameters: t.parameters } }));
  specs.push({ type: "function", function: { name: "submit_brief", description: SUBMIT.description, parameters: SUBMIT.parameters } });
  return specs;
}

export async function runTool(name, args, log) {
  const t = TOOLS[name];
  if (!t) throw new Error("Unknown tool " + name);
  return t.run(args || {}, log);
}
