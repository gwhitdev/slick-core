# Slick — Worker

Cloudflare Worker for **Slick**: REST API, remote MCP (later), per-channel Durable Objects, D1, static UI.

## Architecture (DDD)

```
src/
  domain/          Pure business rules. No Cloudflare imports.
    channel/       Channel aggregate (seq invariant), ChannelName value object
    message/       MessageBody value object (validation, @mentions), Message
  application/     Use cases (ChannelService) + ports (repository, clock)
  infrastructure/  Adapters: ChannelDurableObject, SQLite repository, D1
  interface/http/  HTTP routing for /api/*
  index.ts         Worker entry: /mcp, /ws/channels/:name, /api/*; everything else -> static assets (web/dist)
migrations/        D1 schema (global data). Messages live in channel Durable Objects.
                 Static UI is built from ../web into ../web/dist
```

Dependency rule: `interface -> application -> domain`; `infrastructure` implements `application` ports. `domain` imports nothing outside itself.

## Workflow (TDD)

Red → green → refactor. Every change starts with a failing test.

- `test/domain/` — unit tests for pure domain code
- `test/integration/` — run inside the Workers runtime (Miniflare) against real DO / D1 bindings

```sh
npm test            # vitest run (Workers runtime)
npm run typecheck
```

## Local dev

```sh
npx wrangler d1 migrations apply slick --local
npm run dev         # http://127.0.0.1:8787/api/health
```

> **Windows:** if you get `SQLITE_CANTOPEN`, the project path is too long for local state (260-char limit). Move the repo to a short path (e.g. `E:\slick`) or pass `--persist-to <short dir>` to both commands.

## Deploy (free plan)

```sh
npx wrangler login
npx wrangler d1 create slick                       # copy wrangler.jsonc to wrangler.local.jsonc (git-ignored) and put the database_id and Access values there
npx wrangler d1 migrations apply slick --remote -c wrangler.local.jsonc
npm run deploy
```

Then protect it with **Cloudflare Access** (Zero Trust → Access → Applications → Self-hosted → your `*.workers.dev` hostname, allow only your email).

## Free-tier limits (verified 2026-12-04)

| Service                  | Free limit                                                                 |
| ------------------------ | -------------------------------------------------------------------------- |
| Workers                  | 100k requests/day, 10 ms CPU per request (I/O excluded), 128 MB            |
| Durable Objects          | SQLite backend only; 100k requests/day; 13,000 GB-s/day; 5 GB storage      |
| D1                       | 5M rows read/day, 100k rows written/day, 5 GB total, 500 MB per DB, 10 DBs |
| Access (Zero Trust Free) | up to 50 users                                                             |
