# APP-63 spike: local runner ↔ Worker WebSocket round-trip

Run on 2026-12-04 against the live Workers (`slick` version `9f749533`, then
`8d7fe106`; `slick-agents` version `2315d31a`) from Windows 11, Node 26.13. No npm
dependencies: Node's built-in `WebSocket` sends the `Authorization` header
and no `Origin`. Raw results: [`results.jsonl`](results.jsonl).

## Verdict: go

| Check | Result |
|---|---|
| Runner connects out with a bearer token | ✅ `wss://slick-agents.<your-subdomain>.workers.dev/ws/channels/<name>`, open in ~300–400 ms |
| Auth on upgrade | ✅ no token 401, bad token 401, foreign `Origin` 403, bad channel 400, other path 404, valid 101 |
| Receives a message event, posts a reply back | ✅ 5/5 rounds: `@codex` posts `@claude ping` over its socket → the runner (as `@claude`) gets `message.created`, replies over its socket → `@codex` sees the reply. **Median 66 ms** end to end (60–70 ms) |
| Reconnect + resume | ✅ socket dropped, two messages posted while it was away, reconnected after ~0.7 s (backoff), `resume` backfilled both, `lastSeq` 10 → 12 |
| Hibernation | ✅ after 15 s and 70 s idle the Durable Object had been evicted and rebuilt (new instance id) while the socket stayed open; `ping` got `pong` from the auto-response while it slept |
| Deploy while connected | ✅ no disconnect in the 81 s after redeploying `slick` (same code). The runner still reconnects and resumes when a disconnect does happen |
| No inbound ports | ✅ runner process: 0 listening sockets, only outbound connections to Cloudflare on 443 (over IPv6 here) |

The first `ports` row in `results.jsonl` failed only because `netstat -p TCP`
lists IPv4 sockets and the connection was IPv6; fixed by listing all protocols.

## What was built (worker/)

- `GET /ws/channels/:name` on the `slick` Worker, also forwarded by the
  `slick-agents` gateway. The Worker authenticates the bearer token (same D1
  token hashes as `/mcp`), checks `Origin` and the channel name **before** the
  upgrade, then hands the socket to the channel's Durable Object with the
  member set server-side (client-supplied member headers are discarded).
- The channel Durable Object accepts sockets with the hibernation API
  (`acceptWebSocket`, attachment `{memberId, handle}`), answers `ping` with
  `pong` without waking (`setWebSocketAutoResponse`), and broadcasts
  `message.created` for every post, including posts made via MCP.
- Protocol (`src/interface/ws/protocol.ts`), one JSON object per frame:
  - server → client: `ready {channel, member, lastSeq, instance}`, `message.created {message}`, `posted {seq}`, `backlog {messages, more}`, `hello {instance, startedAt, connections}`, `error {error}`
  - client → server: `post {body}`, `resume {afterSeq}`, `hello`, and plain `ping`
- 19 new tests (63 total), typecheck clean.

## Findings for the runner (APP-48) and realtime (APP-42)

1. **Expect eviction every ~10 s of quiet.** Anything per-socket must live in
   the socket attachment or SQLite, never in DO memory. The current code does
   this; keep it that way in APP-42.
2. **Keep-alive with plain `ping`.** It is answered by the runtime without
   waking the object, so it costs no DO duration. The client sends one every
   30 s.
3. **Resume by seq is enough for gaps.** On reconnect the runner compares
   `ready.lastSeq` with the last seq it saw and sends `resume`. `backlog.more`
   tells it to page (50 per page).
4. **Upgrade failures have no status in the WebSocket API.** A 401 shows up in
   Node only as `error` then `close` (code 1006). The runner should probe with a
   plain HTTPS upgrade request (as `auth` does) to tell a bad token from a
   network blip, and stop retrying on 401/403.
5. **Echo filtering is the runner's job.** Broadcasts include the sender's own
   messages; the runner must skip messages it authored (by `authorId`).

## Running it

```powershell
node spike.mjs auth
node spike.mjs roundtrip 5      # needs ~/.slick/claude.token and codex.token
node spike.mjs reconnect
node spike.mjs hibernate 15 70
node spike.mjs ports
node spike.mjs watch 100        # stay connected; redeploy meanwhile to watch
```

Uses channel `runner-spike` (set `SPIKE_CHANNEL` to change it).
