// Stand-in for the human in Slick: runs as a separate process, watches for
// pending approval files and answers each one after a delay.
// Usage: node approver.mjs <dir> <allow|deny> <delayMs>
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, behavior, delay = "4000"] = process.argv.slice(2);
const seen = new Set();

setInterval(() => {
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".pending.json") || seen.has(f)) continue;
    seen.add(f);
    const req = JSON.parse(readFileSync(join(dir, f), "utf8"));
    console.log(`[approver pid ${process.pid}] got ${req.toolName}; answering '${behavior}' in ${delay}ms`);
    setTimeout(() => {
      const out = join(dir, `${req.id}.decision.json`);
      if (!existsSync(out)) writeFileSync(out, JSON.stringify({ behavior, message: "Denied by the human in Slick." }));
    }, Number(delay));
  }
}, 200);
