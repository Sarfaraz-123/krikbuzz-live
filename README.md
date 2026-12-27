# Krikbuzz Live

A mobile cricket match centre built for India AI Open 2026, Round 2. Follow the public match `demo`, make a next-over prediction, or ask who has hit the most boundaries. Every score comes from a persisted delivery. A reconnecting browser can recover the balls it missed.

[Live site](https://krikbuzz-live-three-vert.vercel.app) · [Watch demo](https://krikbuzz-live-three-vert.vercel.app/matches/demo) · [Render API health](https://krikbuzz-live-odhj.onrender.com/api/health)

The public deployment was checked on 27 December 2026. The chat changes in this checkout still require a [database migration and release](docs/deployment.md#database-and-release-checks). Voice Ask the Match is implemented locally and awaits release.

## What fans can do

- Follow the scoreboard, required run rate, batting and bowling cards, current over and ball-by-ball commentary.
- Keep watching when a new cycle starts. A ten-second banner in the scoreboard and ball-by-ball feed shows the previous winner and margin, or a tie.
- Sign up, predict a run range before an over starts and see the live leaderboard update after settlement.
- Join moderated match chat. Admins can review messages that need a decision.
- Ask questions about stored match facts by text or voice, listen to the answers and read three highlights at the end of an innings.

### Voice Ask the Match

Open **Commentary → Ask the Match**. Select English (India) or Hindi, press the microphone and allow microphone access. Dictation appends to your draft. Stop with the square button or finish speaking. **Cancel** or Escape restores the draft. The listening limit is 15 seconds. Review the text, edit it and press **Ask** to submit.

Try “Who is the top scorer?”, “भारत का स्कोर क्या है?” or “Score kya hai?”. The app recognizes a limited set of Hindi and Hinglish cricket questions. Transcription depends on the browser. Answers are in English. Press the speaker to play or stop the current answer. **Read answers aloud** is off by default.

Use HTTPS or localhost. [Browser speech recognition](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition) may process audio through an external service. Krikbuzz stores no recordings and sends only submitted question text to its API. It remembers the input language on this device. [Speech playback](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis) depends on available voices. Typing works without either feature. See the [voice checks](docs/verification.md#voice-ask-the-match).

## Offline app and scorecard

The production client is installable as a PWA. Its service worker caches the built app shell and static assets; the latest successfully loaded public match and scorecard snapshots are saved per match in browser storage. When a saved scorecard is available offline, `/matches/demo` continues to show it after a refresh with an **Offline — Last updated at** timestamp. Authentication data, chat, predictions and API responses are not part of the service-worker cache.

Open the match while online at least once on each device to save its scorecard. While offline, scorecard viewing remains available; asking questions, signing in, predictions, chat and moderation are disabled. After reconnecting, the match session fetches current snapshots and resumes the existing ordered WebSocket replay from the last locally processed delivery.

## Design and repository

React and Vite build the responsive client. Express serves REST and `ws` handles replay and live updates on the same Node.js server. PostgreSQL stores the match history and enforces uniqueness. Prisma manages the schema and queries, with parameterized SQL for atomic scoring. AI work runs after score publication. See [Architecture](ARCHITECTURE.md) for diagrams, timing evidence and scaling trade-offs.

| Path | Purpose |
|---|---|
| [client/src](client/src/) | Pages, components, REST client, socket synchronization and frontend tests |
| [server/src](server/src/) | Express routes, simulator, WebSocket hub, authentication and AI services |
| [server/prisma](server/prisma/) | Schema, reviewed migrations and development seed |
| [server/tests](server/tests/) · [server/scripts](server/scripts/) | Contract and regression tests, benchmarks and operational checks |
| [docs](docs/) · [deploy](deploy/) | Deployment instructions and optional single-VM configuration |

## Run from a fresh clone

Use Node.js **22.12 or newer in the 22.x line**, npm and Git. Use a dedicated PostgreSQL database with verified TLS. The examples below use a new Supabase project. Commands are for PowerShell. On Linux or macOS use `npm`, `cd` and `cp` in place of `npm.cmd`, `Set-Location` and `Copy-Item`.

```powershell
git clone https://github.com/Sarfaraz-123/krikbuzz-live.git
Set-Location krikbuzz-live
Copy-Item .env.example server/.env
Set-Location server
npm.cmd ci --include=dev
npm.cmd run jwt:init
```

Copy the template only on a new checkout. The JWT helper fills a blank signing key without printing it. Edit the private `server/.env` using [the root example](.env.example).

1. Set `DATABASE_URL` from the Supabase **session pooler** on port 5432 or a direct connection. Encode special characters in the password. Keep `sslmode=verify-full`. Optional `DIRECT_URL` must reach the same database. The transaction pooler on 6543 is incompatible with the simulator lock.
2. Create `server/certs/` and save the project's public root CA as `supabase-ca.crt`. Keep `SUPABASE_CA_CERT_PATH` and the CLI URL's `sslrootcert` pointing to `certs/supabase-ca.crt` relative to `server/`.
3. For a new development database, choose a private test `ADMIN_EMAIL` and a unique `ADMIN_PASSWORD` of at least eight characters. Leave provider keys blank to run without external AI requests.

### Prepare the database

Run these commands **only for a fresh, empty development database**, starting in `server/`.

```powershell
npm.cmd run db:generate
npm.cmd run db:deploy
npm.cmd run seed
npm.cmd run db:status
```

The seed creates the teams, players, admin and `demo`. Repeating it can overwrite an existing admin password. For an **existing database**, generate the client, inspect `npm.cmd run db:status` and follow the [migration procedure](docs/deployment.md#database-and-release-checks). Skip seeding and skip migration deployment when current.

### Start the app and test login

Start one server in `server/` with `npm.cmd run dev`. It starts the simulator automatically. Open another terminal at the repository root for the frontend.

```powershell
Set-Location client
npm.cmd ci
npm.cmd run dev
```

Open the Vite address printed in the terminal and visit `/matches/demo`. The development proxy sends `/api` and `/ws` to port 3000. Set `KRIKBUZZ_DEV_PROXY_TARGET` in the Vite shell if the API runs elsewhere. The [client template](client/.env.example) documents the public origins for split hosting. Never put a secret in a `VITE_` variable.

- **Fan** — In Live, choose **Create account** under Next-over prediction. Use a dedicated local test email, name and password. Sign out, then choose **Sign in** and use the same email and password. The same session works in chat.
- **Admin** — In a separate browser profile, open Commentary and sign in through chat with the private local seed credentials. With all three provider keys blank, an ordinary fan message stays in the private review queue until approved. Never publish these credentials.

## HTTP and WebSocket contracts

Use JSON request bodies. Protected routes expect `Authorization: Bearer <token>`. The server assigns roles. Auth responses include a one-hour token and a user with `id`, `name` and `role`. The API accepts predictions from authenticated users. The UI offers prediction entry to fans.

| Method and path | Body or behavior | Successful response |
|---|---|---|
| `GET /api/health` | Public | `{"status":"ok"}` |
| `GET /api/ready` | Public | 200 `{"status":"ready"}` when serving the stream, otherwise 503 |
| `POST /api/auth/signup` | `{email,password,name}` | 201 `{token,user}` |
| `POST /api/auth/login` | `{email,password}` | 200 `{token,user}` |
| `GET /api/matches` | Public | `{matches:[...]}` |
| `GET /api/matches/:id` | Public | Match, innings, scoreboard and `lastSeq` |
| `GET /api/matches/:id/scorecard` | Public | Batting and bowling by innings, `lastSeq` |
| `GET /api/matches/:id/balls?since=<seq>` | All balls strictly after `seq` in ascending order. Omitted cursor defaults to zero. | `{balls:[...]}` |
| `POST /api/matches/:id/predictions` | Authenticated · `{innings,over,bucket}` with `0-5`, `6-10` or `11+` | 201 `{prediction}` |
| `GET /api/matches/:id/predictions` | Authenticated | `{predictions:[...]}` |
| `GET /api/matches/:id/leaderboard` | Public | `{matchId,leaderboard:[...]}` |
| `POST /api/matches/:id/chat` | Fan · `{text}`. Optional `Idempotency-Key` UUID v4, reused for a retry | 201 `{message}`, approved or pending. Abuse returns 422. A sixth attempt in ten seconds returns 429 with `Retry-After`. |
| `GET /api/matches/:id/chat` | Public · `limit` and either `beforeId` or `afterId` | Approved messages and pagination. Add `order=published` for cursors based on `publicationId`, including delayed approvals. |
| `GET /api/matches/:id/chat/status?ids=1,2` | Fan · up to 50 IDs | Own decisions only, `{matchId,messages:[{id,moderationStatus}]}` |
| `GET /api/matches/:id/chat/moderation` | Admin | Pending review queue |
| `PATCH /api/matches/:id/chat/:messageId/moderation` | Admin · `{action}` with `approve` or `reject` | `{message}` |
| `POST /api/matches/:id/ask` | Public · `{question}` | `{answer:"..."}` |
| `POST /api/matches/:id/simulate` | Admin only | 202 `{status:"started",matchId}` or 409 if already running |

Connect to `/ws?matchId=<id>&since=<seq>`. For example, `/ws?matchId=demo&since=0` requests full replay. Use the last processed sequence for reconnects. Every ball has `type: "ball"` and an increasing integer `seq`, including wides and no-balls. The server sends `subscribed`, replays missed balls in order, drains buffered deliveries and sends `sync_complete` before normal live delivery. Only ball frames advance the delivery cursor. See [recovery details](ARCHITECTURE.md#replay-and-browser-state).

## Verification

Install both projects first. The frontend reuses the server’s Vitest installation. From the repository root, run the following checks.

```powershell
Set-Location server
npm.cmd test
.\node_modules\.bin\prisma.cmd validate --config prisma7.config.ts
Set-Location ../client
npm.cmd test
npm.cmd run lint -- --deny-warnings
npm.cmd run build
Set-Location ..
.\client\node_modules\.bin\oxlint.cmd --deny-warnings server/src server/tests server/scripts server/prisma/seed.js server/prisma7.config.ts
git diff --check
```

### PWA installation and offline recovery

From `client/`, run `npm.cmd run build` and `npm.cmd run preview -- --host 127.0.0.1`. Open the printed localhost URL, visit `/matches/demo` while online and wait for the stream to connect. Install Krikbuzz from the browser’s install control or menu. In browser developer tools, switch the network to **Offline**, refresh `/matches/demo`, and confirm the last scorecard remains visible with its offline timestamp. Confirm that Ask, sign-in, prediction, chat and moderation submissions are disabled. Restore the network and verify the stream returns to connected, missed deliveries appear in order, and the score does not double-count. Use localhost or HTTPS; service-worker registration is enabled in production builds, not Vite development mode.

For load tests on a **dedicated development instance**, set `DIAGNOSTICS_ENABLED=true` before starting the server. Leave AI keys blank. Run these checks from another PowerShell terminal in `server/`.

```powershell
npm.cmd run verify:rest-load
npm.cmd run verify:delivery-cadence
$env:WS_LOAD_CLIENTS = '50'
$env:WS_LOAD_EVENTS = '5'
npm.cmd run verify:websocket-load
```

For a hosted service, use the [read-only stream check](docs/verification.md#production-evaluation) with a recent cursor. It runs without server diagnostics. The local `verify:websocket-load` tool needs the same machine and diagnostics file as the running server. Cadence checks measure receipt intervals. Keep logs private and turn diagnostics off afterwards. [Verification and benchmarks](docs/verification.md) covers test isolation, commands that write data or consume quota, and interpretation of results.

## Round 2 requirements

| Requirement | Status | Evidence and limits |
|---|---|---|
| M1 · Authentication and roles | Pass | JWT, Argon2id and server-side fan/admin guards. [Auth tests](server/tests/app.test.js) |
| M2 · Persistent scoring | Pass | Sequenced balls, legal overs, wickets, extras and run rates. [Scoring](server/tests/scoring.test.js) and [API tests](server/tests/matches.test.js) |
| M3 · Live delivery and recovery | Partial | All 1,500 live receipts arrived in order across 50 clients. The deployed generation timestamp is unavailable. [Socket tests](server/tests/websocket.test.js) |
| M4 · Predictions | Pass | Unique picks, over lock, 10/3/0 points and live rankings. [Prediction tests](server/tests/predictions.test.js) |
| M5 · Moderated chat | Local pass, rollout pending | Match-scoped approvals, private decisions, five messages per ten seconds, 429 on excess and 422 on abuse. [Chat tests](server/tests/chat.test.js) |
| M6 · Grounded AI | Partial | Asynchronous validated commentary and [fact-based Q&A](server/tests/askMatch.test.js). Fallback cannot count as genuine AI for every ball. |
| M7 · Mobile experience | Pass for tested basics | Responsive views, state handling, keyboard controls and accessible labels. [UI tests](client/src/components/matchCentre.test.jsx). Full assistive-technology testing remains open. |

Implemented extras include [Voice Ask the Match](#voice-ask-the-match), [three-highlight innings summaries](server/tests/inningsSummary.test.js), an admin moderation queue and restart recovery. All 40 [recent public summaries](docs/verification.md#production-evaluation) contained three highlights. Redis and multi-instance delivery are proposed only.

## AI usage log

| Use | Verification and failure policy |
|---|---|
| Development | ChatGPT and Codex assisted with implementation, tests, diagnosis and documentation. Generated suggestions were checked against source, contract tests and benchmarks. Human review of inaccurate experimental commentary led to retaining the existing provider chain. |
| Commentary | Groq (`GROQ_API_KEY`) generates batches. Free OpenRouter (`OPENROUTER_API_KEY`) handles failed requests or rejected lines. Sequence, player and outcome checks reject inconsistent text. Stored data supplies a labelled fallback. |
| Voice input and playback | Browser Web Speech APIs handle dictation and reading. They add no application AI calls. Both input modes use the same text validation, rate limit and verified answer options. |
| Ask and summaries | The server computes facts. Models may select a verified answer or exactly three distinct highlight IDs. Invalid responses fall back to stored facts. Unsupported questions get a refusal. |
| Chat | A narrow abuse filter precedes Gemini (`GEMINI_API_KEY`). On technical failure Groq and free OpenRouter can classify within a shared 1.95 s budget. Only a safe verdict publishes. Uncertain or unresolved decisions stay private for admin review. |

## Production and limitations

The [deployment guide](docs/deployment.md) covers Vercel, Render and Supabase. Build `client/` with `npm run build` and publish `dist/`. In `server/` run `npm run db:generate`, `npm run db:status` and `npm run check:production` before `npm start`. Configure one backend replica and use `/api/ready` for Render health checks. The Caddy and systemd examples are optional for self-hosting.

- The simulator targets two seconds per delivery. The deployed 30-ball sample had a 2,003 ms maximum database interval. Estimated transaction start to client receipt was 136.60 ms at P95. [Conditions and limitations](docs/verification.md#production-evaluation) include clock uncertainty and earlier violations.
- Render Free can sleep. A continuously running simulator needs a persistent host. Free model quotas and database storage also limit sustained operation.
- Next priorities are post-release chat and generation timing checks, a supervised rolling restart and a retention strategy that preserves replay. See [measurements and design limits](ARCHITECTURE.md#measurements-and-limits).
