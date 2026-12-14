// Small helpers shared by the server, the tools and the agent.
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const isSolanaAddress = (s) => typeof s === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
export const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
export function rnd(x, d = 2) {
  if (x === null || x === undefined || !Number.isFinite(Number(x))) return null;
  const f = 10 ** d;
  return Math.round(Number(x) * f) / f;
}
export const short = (a) => (typeof a === "string" && a.length > 12 ? a.slice(0, 4) + "…" + a.slice(-4) : a);
export const median = (arr) => {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
