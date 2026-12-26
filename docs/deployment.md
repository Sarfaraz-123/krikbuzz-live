# Phase 5.9 production deployment

These steps are for a future release. No cloud resources have been provisioned. Use the existing Supabase project and the public match `demo`. One backend runs HTTP, WebSockets, simulation and background AI work. The delivery target stays at two seconds with a ten-second inter-match pause.

## Choose the hosts

| Component | Free option | Conditions |
| --- | --- | --- |
| React client | [Cloudflare Pages](https://developers.cloudflare.com/pages/platform/limits/) | Static files only. The [default SPA behavior](https://developers.cloudflare.com/pages/configuration/serving-pages/) supports direct navigation to `/matches/demo` when there is no top-level `404.html`. |
| Node backend | One [Oracle Cloud Always Free VM](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) in [Japan East, Tokyo](https://docs.oracle.com/en-us/iaas/Content/General/Concepts/regions.htm) | The current [Supabase region](https://supabase.com/docs/guides/platform/regions) is Tokyo. Try a free-eligible Ubuntu A1 Flex VM with 1 OCPU, 6 GB RAM and a free boot volume. Check home-region eligibility, capacity, public IP and zero estimated cost first. A VM can keep sockets and the simulator running without inbound requests. Oracle may reclaim idle resources over a seven-day window. |
| Preview only | [Render Free](https://render.com/docs/free) | [WebSockets](https://render.com/docs/websocket) work, but 15 minutes without inbound HTTP or WebSocket messages can put the service to sleep. Outbound scoring alone cannot guarantee uptime. |

Stay within Always Free allocations. Skip upgrades, paid resources and temporary trial-only offers. If no eligible VM is available, keep the continuous demo local until capacity is available. No free option here guarantees uninterrupted service. Proximity should reduce database round trips, but the deployed path still needs measurement.

## Reserve the API hostname and publish the client

1. Once ready to deploy, provision the VM. Point the DNS A record of a hostname you control at its public IP. Use an existing hostname or a free dynamic DNS name. Use DNS-only routing directly to Caddy. Publish AAAA only if IPv6 actually reaches the VM.
2. Permit inbound TCP 80 and 443 in both the cloud network and guest firewall. Restrict SSH to your administration address. Keep port 3000 private. Allow outbound PostgreSQL and HTTPS access.
3. Replace `api.example.com` in the commands below with the real hostname. In a fresh Windows PowerShell window at the repository root with Node 22.12+ in the 22.x line, build the client.

```powershell
Set-Location client
npm.cmd ci
$env:VITE_API_BASE_URL = 'https://api.example.com'
$env:VITE_WS_BASE_URL = 'wss://api.example.com'
npm.cmd run build
```

4. After a successful build, use [Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) and upload **only** `client/dist`. Record the exact assigned HTTPS Pages origin, including any suffix assigned by the host. The client needs the backend below before it can show scores. Close the build shell afterwards. The optional WS variable may be blank to derive WSS from HTTPS.
5. If choosing [Git-integrated builds](https://developers.cloudflare.com/pages/configuration/build-configuration/) instead, set root `client`, build `npm run build`, output `dist`, [NODE_VERSION](https://developers.cloudflare.com/pages/configuration/build-image/) to a patched Node 22.x release, and the same public origin variables. Choose the project type up front. Frontend values are public and require a rebuild when changed. Never upload server configuration or provider keys.

## Prepare the backend

Use a dedicated Linux VM with systemd. Install a patched [Node.js 22.x](https://nodejs.org/en/download) release at least 22.12 with npm and install [Caddy](https://caddyserver.com/docs/install) from the official packages. Verify `/usr/bin/node --version` and `npm --version`. The unit uses that absolute Node path. Adjust both Node paths in the unit if the system installation differs. Avoid a home-directory version manager for this service.

Place a clean copy of the reviewed release in `/opt/krikbuzz-live`. Include `server/`, `deploy/` and the root `.env.example`. Omit all private files, dependencies, logs, local runtimes, build output and Git metadata. One transfer method, **only after the approved release includes Phase 5.9 in HEAD**, is to run these commands from PowerShell at the repository root. Replace the SSH destination with your own. Inspect the file list before transferring anything. A Git archive excludes uncommitted work.

```powershell
$archive = Join-Path $env:TEMP 'krikbuzz-server.tar'
git archive --format=tar --output=$archive HEAD -- .env.example server deploy
tar.exe -tf $archive
scp.exe $archive ubuntu@api.example.com:krikbuzz-server.tar
```

For the first installation, use a fresh directory on the VM. Create the dedicated account once and install the locked dependencies on the target architecture.

```sh
sudo useradd --system --user-group --create-home --home-dir /var/lib/krikbuzz --shell /usr/sbin/nologin krikbuzz
sudo mkdir /opt/krikbuzz-live
sudo tar --no-same-owner -xf "$HOME/krikbuzz-server.tar" -C /opt/krikbuzz-live
cd /opt/krikbuzz-live/server
sudo chown -R krikbuzz:krikbuzz /opt/krikbuzz-live/server
sudo -u krikbuzz -H npm ci --include=dev
sudo -u krikbuzz install -d -m 700 certs logs
sudo -u krikbuzz sh -c 'set -C; umask 077; cat ../deploy/server.env.example > .env'
```

The last command refuses to overwrite an existing file. On an update keep the private file, signing key and CA. Use a private editor on the VM. Do not type secrets as shell arguments, publish terminal output, or source the dotenv file in a shell.

- Download the project's root CA from Supabase Database Settings, SSL Configuration. Transfer it securely to `server/certs/supabase-ca.crt` and make it readable by `krikbuzz`. Use the CA certificate alone. Keep certificate verification enabled.
- In `server/.env`, keep `NODE_ENV=production`, `PORT=3000`, `BIND_HOST=127.0.0.1` and `TRUST_PROXY=loopback`. Set `BROWSER_ORIGINS` to the exact frontend origin such as `https://your-project.pages.dev`. Multiple trusted HTTPS origins may be comma-separated. No wildcard, path, slash suffix or preview domain pattern is accepted. Origin-less clients can still read the public match. Protected routes require their normal tokens.
- Set `DATABASE_URL` from the [Supabase session pooler](https://supabase.com/docs/guides/database/connecting-to-postgres) on port 5432. Use a direct connection for `DIRECT_URL` when reachable, otherwise use session mode. With a blank `DIRECT_URL`, Prisma uses the runtime URL. Both URLs must target the same project and database. Percent-encode credentials and append `?sslmode=verify-full&sslrootcert=certs/supabase-ca.crt` or use `&` to extend existing query parameters. Keep `SUPABASE_CA_CERT_PATH=certs/supabase-ca.crt`. Avoid the transaction pooler on port 6543.
- Supply the existing free-tier keys privately for Groq, OpenRouter and Gemini. Preserve Groq primary, free OpenRouter fallback and Gemini moderation. Missing keys allow deterministic fallback or pending moderation. The existing admin signs in against the saved password hash. Seed credentials are unnecessary.
- Leave `JWT_SECRET` empty in a **new** environment and run the following once. This writes 48 cryptographically random bytes encoded as base64url without printing them. The helper preserves populated keys. Never reuse the Windows development key in production. Store an encrypted backup. Changing the key invalidates current bearer tokens.

```sh
sudo -u krikbuzz -H npm run jwt:init
sudo -u krikbuzz -H npm run db:generate
```

## Check the existing database

From `/opt/krikbuzz-live/server` on the VM, run each command separately. Resolve any failure before continuing.

```sh
sudo -u krikbuzz -H npm run db:status
sudo -u krikbuzz -H npm run check:production
```

The verified database has four applied migrations. **When current, skip deployment of migrations.** The production Prisma configuration checks session mode, verified TLS and the CA path. The application preflight validates settings and reads persisted `demo` state without starting scoring or making AI requests. Neither check establishes that provider keys have quota.

If a future status check identifies pending migrations, confirm the project, review the SQL and migration history, arrange a recoverable backup and stop the old application. Run [Prisma migrate deploy](https://www.prisma.io/docs/orm/prisma-migrate/workflows/development-and-production) once via `sudo -u krikbuzz -H npm run db:deploy` for reviewed pending migrations only. Repeat status and preflight. Stop on divergent, missing, edited or failed migrations or absent demo state. Never use reset, db push, migrate dev, seed or a history rewrite on this database. No migration command runs at service startup.

## Start one service

1. Stop every older local, development, benchmark or hosted simulator connected to this database. Older revisions may lack the database lock. Do not start a second process for verification.
2. Use the supplied unit on the dedicated VM. It runs the read-only preflight and then `/usr/bin/node src/server.js`, the entry point behind `npm start`. It reads `server/.env` through dotenv. The writable `logs` directory must exist even with diagnostics off. Confirm that the service file paths and permissions match the VM.

```sh
cd /opt/krikbuzz-live
sudo install -m 644 deploy/krikbuzz.service /etc/systemd/system/krikbuzz.service
sudo systemd-analyze verify /etc/systemd/system/krikbuzz.service
sudo systemctl daemon-reload
sudo systemctl enable --now krikbuzz
sudo systemctl is-active krikbuzz
curl --fail http://127.0.0.1:3000/api/health
```

3. On a fresh, dedicated Caddy installation, place the site block from `deploy/Caddyfile` in `/etc/caddy/Caddyfile`. Replace `api.example.com` with the real API hostname. Preserve any existing sites. Caddy handles [automatic HTTPS](https://caddyserver.com/docs/automatic-https) and [WebSocket upgrades and forwarding headers](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy). The app trusts only the local proxy for [client IP forwarding](https://expressjs.com/en/guide/behind-proxies/).

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl enable --now caddy
sudo systemctl reload caddy
curl --fail https://api.example.com/api/health
```

4. Expect HTTP 200 and exactly `{"status":"ok"}`. This is a liveness check. Also confirm advancing scores. On an alternate platform supplying a dynamic `PORT`, remove the fixed port, bind to the required interface, and leave `TRUST_PROXY=false` unless the proxy is on trusted loopback. Verify real per-client IP behavior before accepting traffic.

The service acquires a [PostgreSQL session advisory lock](https://www.postgresql.org/docs/current/functions-admin.html#FUNCTIONS-ADVISORY-LOCKS) before accepting traffic or starting workers. Budget one dedicated session in addition to the application pool (up to ten). A second owner fails startup. The session is checked every 15 seconds, with a five-second check timeout. Session errors or missing ownership trigger shutdown. Detection of silent network loss can lag. Keep one replica, no process cluster and no overlapping rollouts. On a lock error, find and stop the old owner. Never force-unlock an active service.

On updates, stop the unit with `sudo systemctl stop krikbuzz`. SIGTERM drains scoring, workers and connections before releasing ownership. Preserve the private configuration and CA, install the reviewed release, repeat dependency and database checks and run `sudo systemctl start krikbuzz`. For a failed code release, stop the service and restore the last schema-compatible application build. Preserve all database rows and migration history.

## Verify the deployment

- Open the assigned Pages URL at `/matches/demo`, reload the page directly and check browser Network for HTTPS API responses and a WSS 101 upgrade. Check live scores, ordered replay after a brief offline interval and the ten-second cycle pause. Inspect login, chat moderation, predictions and Ask with an authorized test account. Avoid repeated provider probes.
- From the VM, use `curl -i -H 'Origin: https://untrusted.invalid' https://api.example.com/api/health` and expect 403. Replace the Origin value with the actual Pages origin and expect 200 with the matching allow-origin header. Verify preflight and socket rejection from an unlisted origin. A request without Origin is allowed. [Login throttling](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#login-throttling) counts 20 attempts per IP and 5 per normalized email per minute. Signup allows 10 per IP per minute. Check the proxy preserves distinct client addresses. Each limit returns 429 and `Retry-After`.
- From an external Windows shell in `server/` with dependencies installed, set `$env:LOAD_TEST_BASE_URL = 'https://api.example.com'` and run `npm.cmd run verify:delivery-cadence`. This attaches to the running service. It measures receipt gaps, not end-to-end latency.
- For a same-host 50-client check, temporarily set `DIAGNOSTICS_ENABLED=true` in the VM's private file, restart the single unit, wait for the log and run `sudo -u krikbuzz -H env WS_LOAD_CLIENTS=50 WS_LOAD_EVENTS=5 npm run verify:websocket-load` from the VM's `server/` directory. Protect the log, disable diagnostics afterwards and restart once. This script uses the server's local log and monotonic clock. Never compare unrelated machines' monotonic timestamps or run `benchmark:live` alongside the service.
- Before claiming acceptance, measure deployed active intervals and generation-to-browser receipt under sustained 50-client load with synchronized clocks, including real network and provider behavior. Separate intentional pauses and report all stalls, transaction errors, missing or duplicate deliveries. Confirm restart and lock release under real systemd signals.

## Commentary fallback investigation

The Phase 5.3.1 log established the totals but omitted the fallback reason. A read-only aggregate over the 289 matching persisted `demo` deliveries (sequences 18,548–18,836) found 36 AI lines and 253 deterministic lines (87.54%). The categories below count deliveries, not provider requests. For combined reasons, rate limiting takes precedence over cooldown.

| Recorded outcome among fallback lines | Deliveries |
| --- | ---: |
| Grounding or format validation rejected a line | 118 |
| Response could not be parsed as required | 12 |
| Rate limiting appeared in the reason | 63 |
| Provider cooldown without a rate limit in the same reason | 56 |
| Both providers reported invalid responses | 4 |
| **Total** | **253** |

All 69 scoreless non-wicket deliveries used fallback. A local regression reproduced a valid “dot ball” sentence being rejected because the validator omitted “ball” for that outcome. The validator now accepts that wording for a genuine dot and the prompt provides a matching example. Rejected provider text was never retained, so the exact number attributable to this defect is unknown. Future enabled diagnostics record a bounded reason category without raw model output. This phase made zero external AI requests and cannot establish a new fallback rate. Keep the existing free provider sequence and asynchronous fallback.
