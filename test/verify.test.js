// Self-check tests: node --test. Uses a real-shaped tool result and deliberately broken briefs.
import test from "node:test";
import assert from "node:assert/strict";
import { checkBrief, numbersIn } from "../src/verify.js";

const results = {
  c1: { name: "TWO / SOL", price_change_pct: { h1: -5.7, h24: 36.65 }, reserve_usd: 150419 },
  c2: { largest_rise: { pct: 52.45, volume_multiple: 1.8 }, pools: [{ reserve_usd: 278378 }] },
};
const good = {
  headline: "TWO rose 52.45% on 1.8x normal volume",
  answer: "The pool holds $150,419 of liquidity and its 24-hour change is 36.65%.",
  verdict: "volume-backed move",
  claims: [
    { text: "Largest rise 52.45%", value: 52.45, ref: "c2.largest_rise.pct" },
    { text: "Volume was 1.8x a normal candle", value: 1.8, ref: "c2.largest_rise.volume_multiple" },
    { text: "Liquidity is $150,419", value: 150419, ref: "c1.reserve_usd" },
    { text: "24h change 36.65%", value: 36.65, ref: "c1.price_change_pct.h24" },
  ],
  limits: [],
};

test("a correct brief passes", () => assert.equal(checkBrief(good, results).ok, true));
test("a wrong value is caught", () => {
  const b = structuredClone(good); b.claims[0] = { text: "Largest rise 55.1%", value: 55.1, ref: "c2.largest_rise.pct" };
  assert.match(checkBrief(b, results).issues.join(), /claimed 55.1 but c2.largest_rise.pct is 52.45/);
});
test("a made-up reference is caught", () => {
  const b = structuredClone(good); b.claims[1].ref = "c9.volume_multiple";
  assert.match(checkBrief(b, results).issues.join(), /unknown call id/);
});
test("a sentence that does not state its value is caught", () => {
  const b = structuredClone(good); b.claims[2].text = "Liquidity is about $150k";
  assert.equal(checkBrief(b, results).ok, true); // approximate k notation within 5% is accepted
  b.claims[2].text = "Liquidity is $200,000";
  assert.match(checkBrief(b, results).issues.join(), /does not state 150419/);
});
test("an uncited number in the answer is caught", () => {
  const b = structuredClone(good); b.answer += " Around 412 wallets joined.";
  assert.match(checkBrief(b, results).issues.join(), /412 is not backed/);
});
test("dates, times and durations are not treated as measurements", () => {
  assert.deepEqual(numbersIn("From 17:25 UTC on 2026-12-14 over the 24-hour window and 6 hours").map((n) => n.v), []);
});
test("rounding to the claim's precision is accepted", () => {
  const b = structuredClone(good); b.claims[0] = { text: "Largest rise 52.5%", value: 52.5, ref: "c2.largest_rise.pct" };
  b.headline = "TWO rose 52.5% on 1.8x normal volume";
  assert.equal(checkBrief(b, results).ok, true);
});
