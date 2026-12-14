// MoveProof front end: streams the agent's steps and renders the verified brief.
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  var short = function (a) { return typeof a === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) ? a.slice(0, 4) + "…" + a.slice(-4) : a; };
  var fmt = function (n) { return typeof n === "number" ? n.toLocaleString("en-US", { maximumFractionDigits: 6 }) : String(n); };
  var state = { run: null, es: null, trace: {}, results: {}, calls: [], timer: null, t0: 0 };

  fetch("/api/config").then(function (r) { return r.json(); }).then(function (c) {
    $("mode-cg").textContent = c.coingeckoMode === "pro" ? "CoinGecko API · live" : c.coingeckoMode === "demo" ? "CoinGecko demo key" : "No CoinGecko key";
    if (c.coingeckoMode !== "none") $("mode-cg").classList.add("ok");
    $("mode-llm").textContent = c.llm.configured ? (c.llm.model || c.llm.provider) : "No model key";
    if (c.llm.configured) $("mode-llm").classList.add("ok");
  });

  var base = ["What is moving on Solana in the last hour, and is it real?"];
  function chips(list) {
    $("chips").innerHTML = list.map(function (q) { return '<button class="chip" type="button">' + esc(q) + "</button>"; }).join("");
    Array.prototype.forEach.call($("chips").children, function (b) { b.onclick = function () { $("q").value = b.textContent; ask(); }; });
  }
  chips(base);
  fetch("/api/suggest").then(function (r) { return r.json(); }).then(function (s) {
    var l = base.slice();
    if (s.symbols && s.symbols[0]) l.unshift("Why did " + s.symbols[0] + " move today?");
    if (s.symbols && s.symbols[1]) l.push("Is the move in " + s.symbols[1] + " broad across pools or just one pool?");
    chips(l);
  }).catch(function () {});

  $("form").onsubmit = function (e) { e.preventDefault(); ask(); };

  function status(html, err) { $("status").innerHTML = html; $("status").className = "status" + (err ? " err" : ""); }

  function kpis(s, sc) {
    s = s || {}; sc = sc || {};
    var items = [
      ["Tool calls", s.tool_calls || 0, "planned by the agent"],
      ["CoinGecko calls", s.coingecko_calls || 0, "onchain API"],
      ["Solana RPC", s.solana_calls || 0, "getSignaturesForAddress"],
      ["Model turns", s.llm_turns || 0, s.tokens_in ? fmt(s.tokens_in + s.tokens_out) + " tokens" : "plan, act, submit"],
      ["Self-check", sc.submissions ? (sc.first_issues ? sc.caught + " fixed" : "clean") : "…", sc.submissions ? (sc.first_issues || 0) + " issues on first draft" : "verifies every number"],
      ["Time", s.total_ms ? (s.total_ms / 1000).toFixed(1) + " s" : ((Date.now() - state.t0) / 1000).toFixed(0) + " s", s.total_ms ? "end to end" : "running"],
    ];
    $("kpis").innerHTML = items.map(function (k) { return '<div class="kpi"><div class="k-label">' + k[0] + '</div><div class="k-val mono">' + esc(k[1]) + '</div><div class="k-sub">' + esc(k[2]) + "</div></div>"; }).join("");
  }

  function argsText(a) {
    return Object.keys(a || {}).map(function (k) { return k + "=" + short(a[k]); }).join(" ");
  }
  function summary(tool, r) {
    if (!r) return "";
    try {
      if (tool === "list_movers" || tool === "find_pools") return r.pools.length + " pools" + (r.pools[0] ? ", top: " + r.pools[0].name + " (1h " + fmt(r.pools[0].price_change_pct.h1) + "%)" : "");
      if (tool === "pool_snapshot") return r.name + " · 1h " + fmt(r.price_change_pct.h1) + "% · 24h " + fmt(r.price_change_pct.h24) + "% · liquidity $" + fmt(r.reserve_usd);
      if (tool === "price_path") return r.largest_rise ? "largest rise " + fmt(r.largest_rise.pct) + "% at " + fmt(r.largest_rise.volume_multiple) + "x volume · largest drop " + fmt(r.largest_drop ? r.largest_drop.pct : 0) + "%" : r.note;
      if (tool === "trade_flow") return r.trades + " trades · buy share " + fmt(r.buy_share_of_volume_pct) + "% · top wallet " + fmt(r.top_wallet_share_pct) + "% · " + r.unique_wallets + " wallets";
      if (tool === "token_pools") return r.pools_with_volume_h1 + " active pools · " + r.pools_moving_same_way_h1 + " moving the same way · " + r.dexes.length + " DEXes";
      if (tool === "token_context") return r.name + " (" + r.symbol + ") · " + (r.categories.join(", ") || "no categories");
      if (tool === "market_backdrop") return "SOL 24h " + fmt(r.sol && r.sol.price_change_pct.h24) + "% · top category " + (r.top_categories_by_volume[0] || {}).name;
      if (tool === "chain_activity") return (r.tx_per_minute != null ? fmt(r.tx_per_minute) + " tx per minute on chain" : "1000+ tx in under a minute on chain") + " · " + fmt(r.failed_share_pct) + "% failed";
    } catch (e) {}
    return "result";
  }

  function addTrace(html, cls, id) {
    var li = document.createElement("li");
    li.className = cls || "";
    if (id) li.id = "t-" + id;
    li.innerHTML = html;
    $("trace").appendChild(li);
    $("trace").scrollTop = $("trace").scrollHeight;
    return li;
  }

  function renderCalls() {
    var cg = state.calls.filter(function (c) { return c.api === "coingecko"; }).length;
    $("calls-hint").textContent = state.calls.length + " requests · " + cg + " CoinGecko · " + (state.calls.length - cg) + " Solana RPC";
    $("calls").innerHTML = state.calls.map(function (c) {
      return '<div class="call"><span class="' + (c.api === "solana" ? "api-sol" : "api-cg") + '">' + (c.api === "solana" ? "SOL" : "CG") + "</span><span>" + esc(c.endpoint) + "</span><span>" + esc(c.by) + " " + esc(c.status) + '</span><span style="text-align:right">' + (c.cache ? "cache" : c.ms + " ms") + "</span></div>";
    }).join("");
  }

  function ask() {
    var q = $("q").value.trim();
    if (!q) return;
    if (state.es) state.es.close();
    clearInterval(state.timer); $("auto").checked = false;
    state = { run: null, es: null, trace: {}, results: {}, calls: [], timer: null, t0: Date.now(), tick: null };
    $("results").hidden = false; $("trace").innerHTML = ""; $("watch").innerHTML = ""; $("watch-card").hidden = true;
    $("verdict").hidden = true;
    $("brief").innerHTML = '<div class="empty"><span class="spinner"></span>The agent is researching. The brief appears once it passes the self-check.</div>';
    $("go").disabled = true; status('<span class="spinner"></span>Agent running');
    kpis({}, {}); renderCalls();
    state.tick = setInterval(function () { if (!state.done) kpis(state.stats || {}, {}); }, 1000);
    var es = new EventSource("/api/ask?q=" + encodeURIComponent(q));
    state.es = es;
    es.onmessage = function (m) { var ev = JSON.parse(m.data); handle(ev); };
    es.onerror = function () {
      es.close();
      if (!state.done) {
        fetch("/api/ask?q=" + encodeURIComponent(q)).then(function (r) { return r.json(); }).then(function (j) { status(esc(j.error || "Connection lost"), true); }).catch(function () { status("Connection lost", true); });
        finish();
      }
    };
  }

  function finish() { state.done = true; clearInterval(state.tick); $("go").disabled = false; }

  function handle(ev) {
    var s = state;
    if (ev.type === "run") s.run = ev.id;
    else if (ev.type === "thinking") { s.thinking = addTrace('<div class="tr-h"><span class="tr-note">Model turn ' + ev.turn + ": planning</span></div>", "think"); }
    else if (ev.type === "note") addTrace('<div class="tr-note">' + esc(ev.text) + "</div>", "think");
    else if (ev.type === "tool_start") {
      s.stats = s.stats || { tool_calls: 0 }; s.stats.tool_calls = (s.stats.tool_calls || 0) + 1;
      addTrace('<div class="tr-h"><span class="tr-id">' + ev.id + '</span><span class="tr-tool">' + esc(ev.tool) + '</span><span class="tr-args">' + esc(argsText(ev.args)) + '</span><span class="tr-ms">…</span></div>', "run", ev.id);
    } else if (ev.type === "tool_end") {
      var li = $("t-" + ev.id); if (!li) return;
      li.className = ev.status === "ok" ? "ok" : "err";
      li.querySelector(".tr-ms").textContent = ev.ms + " ms";
      s.results[ev.id] = { tool: ev.tool, result: ev.result };
      (ev.calls || []).forEach(function (c) { c.by = ev.id; s.calls.push(c); });
      s.stats.coingecko_calls = s.calls.filter(function (c) { return c.api === "coingecko"; }).length;
      s.stats.solana_calls = s.calls.length - s.stats.coingecko_calls;
      renderCalls();
      var sum = document.createElement("div");
      sum.className = "tr-sum";
      sum.textContent = ev.status === "ok" ? summary(ev.tool, ev.result) + "  ›" : "error: " + ev.error;
      sum.onclick = function () {
        var open = li.querySelector("pre");
        if (open) return open.remove();
        var pre = document.createElement("pre"); pre.className = "raw"; pre.textContent = JSON.stringify(ev.result, null, 1); li.appendChild(pre);
      };
      li.appendChild(sum);
    } else if (ev.type === "selfcheck") {
      addTrace('<div class="tr-h"><span class="tr-tool">self-check</span><span class="tr-args">draft ' + ev.submission + " · " + ev.claims + ' claims</span></div><div class="tr-note">' + (ev.ok ? "Every number matched its source field." : esc(ev.issues.length + " issue(s) sent back to the agent: " + ev.issues.slice(0, 3).join("; "))) + "</div>", ev.ok ? "ok" : "err");
    } else if (ev.type === "error") { status(esc(ev.message), true); }
    else if (ev.type === "done") {
      state.es.close(); finish();
      kpis(ev.stats, ev.selfcheck);
      if (ev.brief) { renderBrief(ev.brief, ev.selfcheck); status("Done in " + (ev.stats.total_ms / 1000).toFixed(1) + " s · model " + esc(ev.model || "")); $("watch-card").hidden = false; }
    }
  }

  function renderBrief(b, sc) {
    $("verdict").hidden = false; $("verdict").textContent = b.verdict;
    var ok = b.claims.filter(function (c) { return c.status === "verified"; }).length;
    var check = (b.unresolved && b.unresolved.length)
      ? '<div class="check warn">Self-check: ' + ok + " of " + b.claims.length + " claims verified. " + b.unresolved.length + " still unresolved and marked below.</div>"
      : '<div class="check">✓ Self-check passed: all ' + b.claims.length + " numbers match their source fields" + (sc.first_issues ? ", after the agent fixed " + sc.first_issues + " issue(s) in its first draft" : " on the first draft") + ".</div>";
    var claims = b.claims.map(function (c, i) {
      return '<li><span class="tick' + (c.status === "verified" ? "" : " bad") + '">' + (c.status === "verified" ? "✓" : "!") + "</span><span>" + esc(c.text) + '</span><span class="ref" data-i="' + i + '">' + esc(c.ref) + "</span></li>";
    }).join("");
    $("brief").innerHTML = '<div class="headline">' + esc(b.headline) + '</div><p class="answer">' + esc(b.answer) + "</p>" + check +
      '<div class="sub-h">Claims and their sources</div><ul class="claims">' + claims + '</ul><div class="sub-h">Limits of this evidence</div><ul class="lims">' +
      (b.limits || []).map(function (l) { return "<li>" + esc(l) + "</li>"; }).join("") + "</ul>";
    Array.prototype.forEach.call(document.querySelectorAll(".ref"), function (el) {
      el.onclick = function () {
        var li = el.parentNode, ex = li.querySelector(".ref-data");
        if (ex) return ex.remove();
        var c = b.claims[+el.dataset.i], id = String(c.ref).split(/[.[]/)[0], src = state.results[id];
        var d = document.createElement("div"); d.className = "ref-data";
        d.textContent = c.ref + " = " + fmt(c.data) + (src ? "  ·  from " + src.tool + " (" + id + ")" : "") + (c.why ? "  ·  " + c.why : "");
        li.appendChild(d);
      };
    });
  }

  function recheck() {
    if (!state.run) return;
    $("recheck").disabled = true;
    $("watch").innerHTML = '<div class="empty"><span class="spinner"></span>Re-fetching the cited data</div>';
    fetch("/api/recheck/" + state.run, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then(function (r) { return r.json(); }).then(function (w) {
      $("recheck").disabled = false;
      if (w.error) { $("watch").innerHTML = '<div class="empty">' + esc(w.error) + "</div>"; return; }
      $("watch").innerHTML = '<div class="hint" style="margin-bottom:8px">Checked ' + new Date(w.at).toLocaleTimeString() + " · " + w.calls.length + " requests · " + w.changed + " claim(s) changed by " + w.threshold_pct + "% or more</div>" +
        "<table><thead><tr><th>Claim</th><th>Source</th><th class='r'>Then</th><th class='r'>Now</th><th class='r'>Δ</th><th></th></tr></thead><tbody>" +
        w.rows.map(function (r) { return "<tr><td>" + esc(r.text) + '</td><td class="mono" style="color:var(--teal);font-size:11px">' + esc(r.ref) + '</td><td class="r mono">' + fmt(r.then) + '</td><td class="r mono">' + (r.now == null ? "–" : fmt(r.now)) + '</td><td class="r mono">' + (r.delta_pct == null ? "" : (r.delta_pct > 0 ? "+" : "") + r.delta_pct + "%") + '</td><td><span class="flag ' + r.flag + '">' + r.flag + "</span></td></tr>"; }).join("") + "</tbody></table>";
    }).catch(function () { $("recheck").disabled = false; });
  }
  $("recheck").onclick = recheck;
  $("auto").onchange = function () { clearInterval(state.timer); if ($("auto").checked) { recheck(); state.timer = setInterval(recheck, 300000); } };
})();
