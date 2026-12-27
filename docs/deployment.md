# Deployment guide

[Setup and API](../README.md) · [Architecture](../ARCHITECTURE.md) · [Verification](verification.md)

The [Vercel frontend](https://krikbuzz-live-three-vert.vercel.app/matches/demo) and [Render API](https://krikbuzz-live-odhj.onrender.com/api/health) served the public demo on 27 December 2026. Render handles HTTP, WebSocket upgrades, simulation and background work. Supabase stores durable state. The [production evaluation](verification.md#production-evaluation) predates the chat release described here.

## Decide whether the hosts fit

| Service | Role | Constraint |
|---|---|---|
| [Vercel Hobby](https://vercel.com/docs/plans/hobby) | Personal, non-commercial frontend, project root `client` | Only public origin values belong in the build. Check [plan eligibility](https://vercel.com/legal/terms) before use. |
| [Render Free web service](https://render.com/docs/free) | One Node process, project root `server` | Can sleep after 15 minutes without incoming HTTP requests or WebSocket messages. Internal timers and database writes do not guarantee uptime. Free hours are shared across the workspace. Local disk is ephemeral. |
| [Supabase Free](https://supabase.com/pricing) | Persistent PostgreSQL, direct or session connection | The listed allowance includes 500 MB database size and 5 GB egress. Monitor usage and connection counts. |

Render [supports WebSockets](https://render.com/docs/websocket), but this plan is suitable for a supervised demo only. It cannot guarantee the always-live requirement. A persistent host that stays within an existing free allocation is needed for that guarantee. Select the closest available backend region to Supabase and test measured round trips. Do not assume the nearest region eliminates latency spikes.

## Database and release checks

1. Use a patched Node 22.x version at least 22.12. Install the locked server dependencies with `npm ci --include=dev` in `server/`. Prisma CLI is a development dependency. Generate the client with `npm run db:generate`.
2. Follow [Supabase connection guidance](https://supabase.com/docs/guides/database/connecting-to-postgres). Use a direct connection when reachable or the session pooler on 5432. Keep TLS certificate verification enabled. The runtime and migration connections must point to the same project and database. One lock session is required in addition to the application pool.
3. Run `npm run db:status` with the target settings on a trusted machine. The repository has [five migrations](../server/prisma/migrations/). If current, skip migration deployment. Stop on edited, failed, divergent or missing history. For pending migrations, review the SQL, arrange a recoverable backup, stop the old writer and run `npm run db:deploy` once. Repeat status. Never reset, push a schema, run development migrations or seed the existing database.
4. Run `npm run check:production` with the final private configuration and CA available. It validates settings and reads persisted `demo` state without starting a simulator or testing provider keys. An unsuccessful check blocks startup.

### Chat rollout

The read-only Supabase status check showed one pending migration, [20261227160000_chat_delivery](../server/prisma/migrations/20261227160000_chat_delivery/migration.sql). It adds nullable columns, indexes, a sequence and a trigger. The migration role needs permission to alter `Message` and create these objects. Allow for table and index locks. Check runtime permissions on the sequence if the writer uses a different role.

1. Disable automatic releases during the change. Complete steps 1–3 above in a maintenance window. If any other migration is pending, stop and reconcile the history first. Confirm `npm run db:status` reports the database is current.
2. Keep provider credentials private and replace any exposed key in the provider dashboard and Render. No new runtime variable is required. Confirm `BROWSER_ORIGINS=https://krikbuzz-live-three-vert.vercel.app`. Run step 4, roll out Render first and check `/api/health`, `/api/ready` and a rising `lastSeq`.
3. Check `GET /api/matches/:id/chat?limit=1&order=published` using `demo`. Expect 200 and a positive `publicationId` on each returned message. Only then release the client. The previous backend does not support this cursor or the private decision endpoint.
4. In Vercel keep `VITE_API_BASE_URL=https://krikbuzz-live-odhj.onrender.com` and `VITE_WS_BASE_URL=wss://krikbuzz-live-odhj.onrender.com`. Rebuild, refresh the direct match link and confirm WSS status 101. Check the new title and browser console on mobile.
5. Repeat the [read-only benchmark](verification.md#production-evaluation). Test posting, late approval, rejection, retry and 429 in a separate test deployment with its own database and test accounts. Do not run mutation or abuse tests against the public demo.

## Render backend

Use one [Node web service](https://render.com/docs/web-services) with root `server`. Set [Node version](https://render.com/docs/node-version) using `NODE_VERSION` or the supported project engine range.

| Setting | Value |
|---|---|
| Build command | `npm ci --include=dev && npm run db:generate` |
| Start command | `npm run check:production && exec node src/server.js` |
| Health check path | `/api/ready` |
| Runtime | `NODE_VERSION=22.24.0` (tested), `NODE_ENV=production`, `BIND_HOST=0.0.0.0` and the platform's dynamic `PORT` |
| Origins | `BROWSER_ORIGINS` set to the exact HTTPS Vercel production origin. Separate multiple trusted origins with commas. Omit paths, trailing slashes, wildcards and untrusted previews. |
| Proxy | Keep `TRUST_PROXY=false`. The app supports loopback trust only for a same-machine proxy. Verify client IP attribution because users behind a shared platform proxy can share IP limits. |
| Pacing | `DELIVERY_INTERVAL_MS=2000` across all cycles. Remove the obsolete `MATCH_INTERVAL_MS` setting. |
| Diagnostics | `DIAGNOSTICS_ENABLED=false` during ordinary operation |

Use the platform's [private settings and secret files](https://render.com/docs/configure-environment-variables). Configure the following values without committing or logging them.

- Save the project's CA certificate alone as `supabase-ca.crt`. Set `SUPABASE_CA_CERT_PATH=/etc/secrets/supabase-ca.crt`. Use an appropriate path for each machine. Never upload a private key.
- Configure `DATABASE_URL` and optional `DIRECT_URL`. Percent-encode credentials. Include `sslmode=verify-full` and `sslrootcert=/etc/secrets/supabase-ca.crt` on the service. The Prisma CLI checks that the root certificate path matches `SUPABASE_CA_CERT_PATH`. Use the local CA path when running the CLI elsewhere.
- Generate a distinct `JWT_SECRET` for this deployment. One option is `npm run jwt:init` in a separate private checkout with a new `server/.env` and blank signing key. The helper stores 48 random bytes as base64url without printing the secret. Transfer it privately to the dashboard. Preserve the key across restarts. Rotating it invalidates existing tokens.
- Keep `GROQ_API_KEY`, `OPENROUTER_API_KEY` and `GEMINI_API_KEY` on the backend for live features. Preserve the free provider settings in [the template](../.env.example). Gemini is primary for chat. Eligible configured providers can handle technical failures within the same deadline. With all keys blank, ordinary chat goes to manual review. Omit seed credentials and experimental provider settings.

### Rolling replacement

Use **one replica**. Stop local simulators connected to this database. Leave automatic deployments off until you verify the first supervised rollout. The shell's `exec` passes shutdown signals directly to Node. Let Render assign `PORT` and supply [its built-in variables](https://render.com/docs/environment-variables) `RENDER=true` and `RENDER_SERVICE_ID`. Do not supply these markers on a standalone host.

[Render switches traffic before it stops the old process](https://render.com/docs/deploys). The new service binds its port, then tries the same PostgreSQL session lock. During contention it follows committed scores and becomes [ready](https://render.com/docs/health-checks) only after seeing progress. It has up to 120 seconds to acquire ownership. The old process drains its in-flight tick and releases the lock on SIGTERM. The replacement catches up and starts scoring from the stored sequence. A timeout closes the waiting session and fails startup. Investigate a competing simulator, stalled database or failed shutdown before retrying. Never bypass the lock.

During a supervised replacement, check continuous sequence numbers on an existing socket and on a new subscription. Confirm the replacement becomes the owner and the previous process exits. Allow connection headroom for both processes. The relay only bridges the score stream and related updates during replacement. Chat broadcasts and rate-limit counters remain local to each process. Check chat history after reconnecting.

## Vercel frontend

Select the [Vite preset](https://vercel.com/docs/frameworks/frontend/vite), root `client`, Node 22.x, install command `npm ci`, build command `npm run build` and output `dist`. Supply `VITE_API_BASE_URL` as the HTTPS API origin and `VITE_WS_BASE_URL` as the WSS origin. Do not append `/api` or `/ws`. The client can derive WSS from HTTPS if the socket setting is blank. Rebuild after changing these public values.

[client/vercel.json](../client/vercel.json) supplies the SPA rewrite for direct navigation to `/matches/demo`. This path also passed a direct browser refresh on the deployed site.

Use the final Vercel production origin in the backend allowlist. Verify it again if the hostname changes. No server files, private environment files or provider keys belong in the browser build.

## Optional self-hosting with Caddy and systemd

The [service unit](../deploy/krikbuzz.service), [Caddyfile](../deploy/Caddyfile) and [VM environment template](../deploy/server.env.example) are for a dedicated Linux host. These files use different binding and proxy settings from Render. Use them only with infrastructure you can run without activating billing.

- Place the reviewed release at `/opt/krikbuzz-live`. Install Node at `/usr/bin/node` or adjust both unit commands. Use the dedicated `krikbuzz` user. Install dependencies on the target architecture.
- Provide private `server/.env`, `server/certs/supabase-ca.crt` and a writable `server/logs/` for the service. Bind to `127.0.0.1:3000` and set `TRUST_PROXY=loopback` for same-host Caddy. Replace the sample hostname. Allow public HTTPS and WSS through Caddy, keeping port 3000 private.
- Perform the database checks. Install the reviewed unit under `/etc/systemd/system/`, run `sudo systemctl daemon-reload` and `sudo systemctl enable --now krikbuzz`. The unit runs preflight and then the same entry point as `npm start`. Never start a second copy.
- For replacement or rollback, stop the current process first. Keep the private configuration and use a schema-compatible release. Do not reverse database history.

## Verification before sharing a link

Check that `GET /api/health` returns exactly `{"status":"ok"}` and `GET /api/ready` returns 200. Verify direct SPA reload, valid TLS and a WSS 101 upgrade. Exercise allowed and rejected Origins, login, a fan prediction, moderation, Ask and ordered reconnect. Confirm client IP handling and one simulator after a restart. The health endpoint checks HTTP liveness only. Verify that `lastSeq` advances independently.

Run the [timing checks](verification.md#performance-checks) on the deployed path. Check database size and egress during continuous operation. At roughly 322 bytes per historical delivery including Ball indexes, 43,200 deliveries per day would add about 14 MB/day to that relation alone. This rough sizing estimate varies with commentary, free space and other workload. Plan for storage before approaching the quota. Preserve match history.
