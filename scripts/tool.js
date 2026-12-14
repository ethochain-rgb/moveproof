// Runs one tool from the command line: node scripts/tool.js pool_snapshot '{"pool":"..."}'
import { runTool } from "../src/tools.js";
const [name, json] = process.argv.slice(2);
const log = [];
const t0 = Date.now();
try {
  const r = await runTool(name, json ? JSON.parse(json) : {}, log);
  console.log(JSON.stringify({ ms: Date.now() - t0, calls: log, result: r }, null, 1));
} catch (e) { console.error("ERR", e.message, JSON.stringify(log)); process.exit(1); }
