// Runs real questions through the agent and prints measured stats. Usage: node scripts/eval.js "question" ["question" ...]
import { newRun, runAgent } from "../src/agent.js";
import fs from "node:fs";
const qs = process.argv.slice(2);
const out = [];
for (const q of qs) {
  const run = newRun(q);
  await runAgent(run, (ev) => { if (ev.type === "tool_start") process.stderr.write("  " + ev.id + " " + ev.tool + "\n"); if (ev.type === "selfcheck") process.stderr.write("  selfcheck #" + ev.submission + " issues=" + ev.issues.length + "\n"); });
  const row = { q, status: run.status, error: run.error, model: run.model, models: run.models, stats: run.stats, selfcheck: { submissions: run.selfcheck.submissions, first_issues: run.selfcheck.first_issues, caught: run.selfcheck.caught, issues: run.selfcheck.issues_log }, brief: run.brief && { headline: run.brief.headline, verdict: run.brief.verdict, answer: run.brief.answer, claims: run.brief.claims.map((c) => ({ text: c.text, ref: c.ref, status: c.status })), limits: run.brief.limits, unresolved: run.brief.unresolved } };
  out.push(row);
  console.log(JSON.stringify(row, null, 1));
}
fs.mkdirSync("evals", { recursive: true });
fs.writeFileSync("evals/run-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json", JSON.stringify(out, null, 1));
