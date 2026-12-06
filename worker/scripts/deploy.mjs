// Deploys the slick Worker with wrangler.local.jsonc when it exists (your real
// D1 id and Access settings, not committed), else the committed wrangler.jsonc.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const config = existsSync("wrangler.local.jsonc") ? "wrangler.local.jsonc" : "wrangler.jsonc";
console.log(`Deploying with ${config}`);
const { status } = spawnSync("npx", ["wrangler", "deploy", "-c", config, ...process.argv.slice(2)], {
  stdio: "inherit",
  shell: process.platform === "win32",
});
process.exit(status ?? 1);
