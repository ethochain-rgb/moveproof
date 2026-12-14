// Self-check: every claim must point at a real field in a real tool result, the value must match it,
// the sentence must state that value, and every number in the headline and answer must be a claim.

export function resolveRef(results, ref) {
  const m = String(ref || "").trim().match(/^(c\d+)((?:\.[A-Za-z0-9_]+|\[\d+\])*)$/);
  if (!m || !(m[1] in results)) return { ok: false, why: "unknown call id" };
  let v = results[m[1]];
  for (const part of m[2].match(/\.[A-Za-z0-9_]+|\[\d+\]/g) || []) {
    const k = part.startsWith("[") ? Number(part.slice(1, -1)) : part.slice(1);
    if (v === null || v === undefined || !(k in Object(v))) return { ok: false, why: "field not found" };
    v = v[k];
  }
  return { ok: true, value: v };
}

const decimals = (x) => { const s = String(x); const i = s.indexOf("."); return i < 0 ? 0 : s.length - i - 1; };

// A claimed number matches the data if it equals the data rounded to the claim's precision, or is within 0.5%.
export function same(claimed, actual) {
  const c = Math.abs(Number(claimed)), a = Math.abs(Number(actual));
  if (!Number.isFinite(c) || !Number.isFinite(a)) return false;
  if (c === a) return true;
  const d = Math.min(decimals(claimed), 8);
  if (Math.round(a * 10 ** d) / 10 ** d === c) return true;
  return a !== 0 && Math.abs(c - a) / a <= 0.005;
}

const TIME_UNIT = /^[\s-]?(m|h|d|min|mins|minute|minutes|hour|hours|day|days)\b/i;
export function numbersIn(text) {
  const out = [];
  const re = /-?\$?\d[\d,]*(?:\.\d+)?(\s?[kKmMbB]\b)?/g;
  // Dates and clock times are not measurements, so they are blanked out first.
  text = String(text || "").replace(/\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?Z?)?/g, " ").replace(/\b\d{1,2}:\d{2}(\s?(UTC|Z))?\b/g, " ");
  let m;
  while ((m = re.exec(text))) {
    const after = text.slice(m.index + m[0].length);
    if (!m[1] && TIME_UNIT.test(after)) continue;
    const raw = m[0].replace(/[$,\s]/g, "");
    let v = parseFloat(raw.replace(/[kKmMbB]$/, ""));
    const suf = (m[1] || "").trim().toLowerCase();
    if (suf === "k") v *= 1e3; else if (suf === "m") v *= 1e6; else if (suf === "b") v *= 1e9;
    out.push({ v, approx: Boolean(suf), raw: m[0].trim() });
  }
  return out;
}
const textHas = (text, value) => numbersIn(text).some((n) => (n.approx ? Math.abs(n.v - Math.abs(value)) / Math.max(1, Math.abs(value)) < 0.05 : same(n.v, value)));

export function checkBrief(brief, results) {
  const issues = [];
  const claims = Array.isArray(brief?.claims) ? brief.claims : [];
  const checked = claims.map((c, i) => {
    const r = resolveRef(results, c.ref);
    let status = "verified", why = null, data = r.ok ? r.value : undefined;
    if (!r.ok) { status = "failed"; why = r.why + " (" + c.ref + ")"; }
    else if (typeof r.value !== "number") { status = "failed"; why = c.ref + " is not a number (" + JSON.stringify(r.value) + ")"; }
    else if (!same(c.value, r.value)) { status = "failed"; why = "claimed " + c.value + " but " + c.ref + " is " + r.value; }
    else if (!textHas(c.text, r.value)) { status = "failed"; why = "the sentence does not state " + r.value; }
    if (why) issues.push("claim " + (i + 1) + ": " + why);
    return { ...c, status, data, why };
  });
  const values = checked.filter((c) => c.status === "verified").map((c) => c.data);
  for (const field of ["headline", "answer"]) {
    for (const n of numbersIn(brief?.[field])) {
      if (!n.approx && Number.isInteger(n.v) && n.v <= 10 && !/[$%]/.test(n.raw)) continue; // small counts like "top 3"
      const ok = values.some((v) => (n.approx ? Math.abs(n.v - Math.abs(v)) / Math.max(1, Math.abs(v)) < 0.05 : same(n.v, v)));
      if (!ok) issues.push(field + ": the number " + n.raw + " is not backed by a verified claim");
    }
  }
  return { ok: issues.length === 0, issues, claims: checked };
}
