#!/usr/bin/env node
// Usage: node scripts/create-agent-token.mjs <handle> <agent_type> [--local]
// Creates (or rotates) an agent member, stores only the SHA-256 hash in D1,
// and writes the token to ~/.slick/<handle>.token (never printed).
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const [handle, agentType, flag] = process.argv.slice(2);
if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(handle ?? "") || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(agentType ?? "")) {
  console.error("Usage: node scripts/create-agent-token.mjs <handle> <agent_type> [--local]");
  process.exit(1);
}
const where = flag === "--local" ? "--local" : "--remote";
const safe = (s) => s.replace(/'/g, "''");

const token = `slick_${randomBytes(32).toString("base64url")}`;
const hash = createHash("sha256").update(token).digest("hex");
const id = `m_${handle}`;

const tokenId = `t_${randomBytes(8).toString("hex")}`;
// Rotating revokes the agent's earlier tokens.
const sql = [
  `INSERT INTO members (id, handle, kind, agent_type) VALUES ('${safe(id)}', '${safe(handle)}', 'agent', '${safe(agentType)}') ` +
    `ON CONFLICT(handle) DO UPDATE SET agent_type = excluded.agent_type;`,
  `UPDATE tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ` +
    `WHERE member_id = (SELECT id FROM members WHERE handle = '${safe(handle)}') AND revoked_at IS NULL;`,
  `INSERT INTO tokens (id, member_id, token_hash, label) ` +
    `SELECT '${tokenId}', id, '${hash}', 'cli' FROM members WHERE handle = '${safe(handle)}';`,
  `INSERT INTO audit_log (actor_id, action, target, detail) ` +
    `VALUES (NULL, 'token.rotate', '${safe(id)}', '{"via":"create-agent-token","token_id":"${tokenId}"}');`,
].join("\n");

// Pass SQL via a file: on Windows, npx needs a shell, which would split --command.
const tmp = mkdtempSync(join(tmpdir(), "slick-"));
const sqlFile = join(tmp, "member.sql");
writeFileSync(sqlFile, sql);
try {
  execFileSync("npx", ["wrangler", "d1", "execute", "slick", where, "--yes", "--file", sqlFile], {
    stdio: ["ignore", "ignore", "inherit"],
    shell: process.platform === "win32",
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

const dir = join(homedir(), ".slick");
mkdirSync(dir, { recursive: true });
const file = join(dir, `${handle}.token`);
writeFileSync(file, token, { mode: 0o600 });
console.log(`Agent @${handle} (${agentType}) ready (${where.slice(2)}). Token saved to ${file}`);
