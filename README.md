# Krikbuzz Live

Krikbuzz Live is a cricket match centre project for **India AI Open 2026, Round 2**. It combines a Node.js and Express API, persisted PostgreSQL match state, a sequence-aware WebSocket delivery stream, and a responsive React match centre.

## Project overview and objective

The project objective is to give fans one place to follow a cricket match as it happens: a current score, ball-by-ball updates, predictions, fan chat, and answers grounded in stored match data. The intended demo match ID is `demo`.

The current implementation covers match listing, live score synchronization, scorecards, recent delivery history, reconnect recovery, next-over predictions with persisted settlement and match-scoped rankings, match chat with reconnect recovery, and grounded Ask the Match Q&A. The frontend includes fan sign-in/sign-up, prediction entry and history, a live leaderboard, an admin moderation queue, persisted commentary, and the Ask panel in the match centre. Gemini automatically approves safe messages and blocks abusive ones; uncertain or unavailable classifications stay private for admin review.

## Contents

[Overview](#project-overview-and-objective) · [Problem statement](#problem-statement-summary) · [Status](#current-development-status) · [Implemented features](#implemented-features) · [Technology](#technology-stack) · [Architecture](#high-level-system-architecture) · [Structure](#project-structure) · [Prerequisites](#prerequisites) · [Environment](#environment-variables) · [Free AI providers](#free-ai-provider-foundation) · [Installation](#local-installation) · [Database](#database-setup-migrations-and-seeding) · [Run](#run-the-apps) · [API](#api-endpoints) · [Testing](#testing) · [Security](#security-considerations) · [Limitations](#known-limitations-and-setup-dependencies) · [Roadmap](#upcoming-development-roadmap)

## Problem statement summary

The hackathon brief asks for a mobile-first cricket experience that fans can keep open through a match. It calls for every delivery to reach connected fans within one second, ordered recovery of missed deliveries after reconnecting, next-over predictions and a live leaderboard, rate-limited moderated chat, and grounded AI commentary and match Q&A that do not block scoring. The simulator must keep the `demo` match live with at least one delivery every three seconds.

## Current development status

| Status | What is present |
| --- | --- |
| Implemented | Backend health, auth, match reads, scorecards, predictions, leaderboard, and moderated match chat; per-user chat rate limiting; same-server WebSocket broadcasting and ordered delivery replay; persisted match results and automatic cycle transition; API-backed match listing and detail; sequence-aware score, scorecard, delivery, and chat synchronization; reconnect recovery; responsive Midnight Teal UI with compact traditional scorecard tables and innings/cycle summaries. |
| Automated checks | Phase 5.10 passed all 220 backend tests across 20 files and 100 frontend tests across 7 files on Windows. The production client build and both lint checks passed. |
| Day 3 / Phase 3.8 | Prediction, leaderboard, fan chat, shared JWT session handling, and admin moderation integration are implemented. Automated suites and controlled live-database verifications pass; temporary prediction verification covers two innings and a new cycle. Browser-level cross-panel session and viewport checks remain outstanding. |
| Day 4 / Phase 4.1 | Reusable free-only Groq/OpenRouter/Gemini AI service, provider configuration, sanitized catalog verification, bounded retries/cooldowns, and focused tests are implemented. |
| Day 4 / Phase 4.2 | Non-blocking, bounded per-delivery commentary generation is wired after commit and score broadcast. Groq is primary, OpenRouter is fallback, and unsafe or failed generations use deterministic stored-data commentary. |
| Day 4 / Phase 4.3 | Commentary is persisted idempotently on `Ball`, delivered through separate `commentary_update` frames with bounded reconnect recovery, and shown in the existing Commentary tab. Restart recovery scans unfinished deliveries in bounded pages to a fixed persisted-sequence high-water mark. |
| Day 4 / Phases 4.4–4.6 | Ask the Match retrieves persisted cycle facts, calculates supported statistics server-side, and uses Groq/OpenRouter to select only an exact verified answer option. Its public API is rate limited; the responsive Ask panel is in the match centre's Commentary view. Gemini remains dedicated to chat moderation. |
| Day 4 / Phases 4.7–4.8 | Player wicket-takers are distinguished from team wickets and bowling-figure questions include available bowlers. A shared bounded priority coordinator places interactive Q&A ahead of commentary and summaries; restart commentary recovery uses a labelled deterministic fallback so it consumes no provider quota. |
| Day 4 / Phase 4.9 | Completed innings enqueue an asynchronous, idempotent summary job. Summaries persist exactly three grounded highlights per match/cycle/innings, replay through an independent `innings_summary` WebSocket event, and render in the Commentary feed with AI or data-based fallback attribution. |
| Day 4 / Phase 4.10 | Final automated regression, schema validation, lint and production build are run with mocked AI providers. Live provider checks are not repeated; persistence migration status and any real-database verification are reported separately. |
| Phase 5.3.1 | **Strict timing targets missed.** In [ten minutes with 50 local clients](docs/phase-5.3.1.md), all 14,450 receipts arrived in order. Three of 286 active intervals exceeded three seconds. Four of 289 deliveries took over one second to reach clients. |
| Day 5 / Phases 5.4–5.8 | [Local mixed load and restart results](#day-5-mixed-load-and-restart-checks) use an isolated database and delayed provider failures. Final performance acceptance requires a deployed run. |
| Day 5 / Phase 5.9 | [Production preparation](#production-deployment) verified locally and with read-only Supabase checks. Hosting, public origins, browser tests and deployed timing acceptance are pending. |
| Day 5 / Phase 5.10 | [Live commentary verification](#phase-510-live-commentary-verification) found 30 verified Groq lines across 30 consecutive deliveries using eight free requests. This was a short, single-client check. |
| Phase 2.6 status | Remains open. Sustained cadence, public-network latency and browser checks across all requested viewports still need verification. |
| Fixtures | Contract-shaped examples remain under `client/src/data/fixtures.js` for tests. The normal app does not fall back to fixtures when the backend is unavailable. |
| Manual checks reported by the project owner | Before this UI pass, live score/scorecard updates, innings transition, chase metrics, match result, automatic cycle restart, WebSocket reconnect, missed-delivery replay, outage recovery, and mobile responsiveness were reported working locally. |
| Not yet verified | Recovery from a prolonged underlying network outage, long-running demo simulator uptime through repeated transitions, production deployment, multi-instance delivery, and external-network one-second delivery remain unverified. The controlled temporary-match prediction check does cover innings and cycle transitions. A focused test injects transient errors, and a later local `P2028` retry episode recovered in the existing process. |

## Implemented features

- `GET /api/health` returns exactly `{"status":"ok"}`.
- Public match read APIs return persisted match summaries, current-cycle innings and scoreboard state, batting and bowling figures calculated from persisted deliveries, and sequence-ordered ball history for a `since` cursor.
- Ask the Match calculates supported facts from one persisted match-cycle snapshot. Groq primary and OpenRouter free fallback may select only an exact server-built answer option; unsupported, unavailable, prediction and prompt-injection questions are refused before any provider call.
- Completed innings summaries use persisted balls and innings totals, store exactly three candidate-backed highlights, recover unfinished work after restart, and do not alter the delivery sequence.
- WebSocket clients subscribe with `/ws?matchId=<id>&since=<seq>`. The server replays persisted deliveries after that cursor, then sends live deliveries to that match’s subscribers.
- The React app loads match cards, details, and scorecards from the backend. It opens the match-specific WebSocket after snapshots load and merges replayed/live events by sequence.
- Detail and scorecard snapshots keep independent `lastSeq` watermarks. The client connects from the lower watermark, applies only later events to each view, refreshes authoritative snapshots at synchronization and innings/cycle transitions, and discards stale REST responses.
- Recent ball history seeds a deduplicated 50-event feed. The stream keeps the match-wide cursor through innings and simulator-cycle transitions and recovers gaps through persisted replay.
- Signup creates fan accounts with Argon2id password hashes. Login issues JWT bearer tokens. Signup input cannot assign an admin role.
- The seed creates or updates an admin account, India and Australia, 22 players, and the `demo` match with its initial innings state.
- The server connects to PostgreSQL through Prisma and starts the in-process `demo` simulator during startup. Each simulator tick stores a ball and updates the innings and match state in a transaction. Delivery sequence numbers increase from the match’s stored `lastSeq`.
- The simulator targets a two-second interval and begins its first tick immediately. A failed tick retries after one second, then every two seconds until success resets the backoff.
- When the second innings ends, its transaction stores the result and marks the match completed without advancing the cycle. The match stays completed for `MATCH_INTERVAL_MS` (default 10,000 ms), then the next cycle starts. The result uses the persisted target, runs, wickets, and team IDs. Ties are labelled `Match tied`.
- Match detail includes a server-derived `nextCycleAt` deadline and up to 20 recent persisted completed-cycle summaries. The scoreboard countdown follows that deadline after refresh/reconnect. The delivery timeline renders the previous result and an innings transition summary without assigning lifecycle events delivery sequence numbers.
- `lastSeq` is preserved when the next cycle is created. Reconnecting during the completed pause receives the completed REST snapshot; the next cycle’s first ball continues the WebSocket sequence. Match and scorecard snapshots are retried if their cycle values straddle a cycle transition.
- Error logging records the error type and code without printing the full error message, which could contain connection details.

## Technology stack

| Technology | Purpose and current use |
| --- | --- |
| Node.js (ES modules) | Runs the backend and project scripts. Node.js 22 LTS is used for local setup. |
| Express | Provides health, auth, match-read, and admin simulator HTTP routes. |
| Prisma 7 and `@prisma/adapter-pg` | Defines the PostgreSQL schema, runs migrations, and connects backend queries through the `pg` driver adapter. |
| Supabase PostgreSQL | Hosted PostgreSQL database only. App authentication remains JWT-based; Supabase Auth and Supabase Realtime are not used. |
| `argon2`, `jsonwebtoken`, and Zod | Hash passwords, sign and verify bearer tokens, and validate auth request bodies. |
| React, Vite, React Router, and Tailwind CSS | Responsive match listing/details pages, same-origin development proxy, and production client build. |
| Native Fetch API | Cancellable JSON requests for health, matches, scorecards, ball history, and Ask the Match. |
| Lucide React | Consistent interface icons. |
| Supertest | Backend HTTP contract tests. |
| Vitest | Frontend component/utility and backend tests. The client test command reuses the Vitest installation in `server/` to avoid a second copy. |
| Oxlint | Client lint command. There is no backend lint script. |
| `ws` | WebSocket delivery transport attached to the existing HTTP server. |
| `@google/genai` | Server-side Gemini chat moderation with a constrained safe/abusive/uncertain classification and bounded request timeout. |
| Node.js Fetch API | Shared server-side Groq, OpenRouter, and Gemini text-generation adapter; no extra provider SDKs are required. |

## High-level system architecture

```mermaid
flowchart LR
  Browser["React + Vite match centre<br/>scores, predictions, chat, Ask the Match"]
  ApiClient["Fetch API service<br/>REST snapshots, history, Q&A"]
  Sync["MatchSyncSession<br/>per-view sequence watermarks"]
  ClientSocket["MatchConnection<br/>ordered replay + reconnect"]
  Fixtures["Contract fixtures<br/>automated tests only"]

  subgraph Backend["Node.js backend"]
    HTTP["Existing Node HTTP server<br/>one port"]
    API["Express HTTP API<br/>health, auth, match reads, Ask, chat, predictions"]
    Auth["JWT checks<br/>Argon2id password hashes"]
    Simulator["In-process demo simulator"]
    Bus["In-memory ball listener bus"]
    Hub["Match-scoped WebSocket hub<br/>/ws"]
    Prisma["Prisma 7<br/>PostgreSQL adapter"]
    AskFacts["Grounded Ask resolver<br/>server facts + exact answer selection"]
    AiCoordinator["Shared bounded AI queue<br/>interactive > live > background"]
    Commentary["Bounded commentary queue<br/>generation + persistence"]
    Summary["Innings summary worker<br/>3 grounded highlights + recovery"]
    Moderation["Gemini chat moderation<br/>safe / abusive / review"]
    Clients["Subscribed browser clients"]

    HTTP --> API
    HTTP --> Hub
    API --> Auth
    API --> Prisma
    API --> AskFacts
    AskFacts --> AiCoordinator
    API --> Moderation
    Simulator --> Prisma
    Simulator --> Bus
    Simulator -. post-commit .-> Commentary
    Simulator -. innings complete .-> Summary
    Commentary --> AiCoordinator
    Summary --> AiCoordinator
    Summary --> Prisma
    Summary --> Hub
    Commentary --> Prisma
    Commentary --> Hub
    Moderation --> Gemini
    Bus --> Hub
    Hub --> Clients
  end

  Database[(Supabase PostgreSQL)]
  FreeProviders["Groq / OpenRouter<br/>free models only"]
  Gemini["Gemini<br/>moderation only"]
  Prisma --> Database
  Commentary --> FreeProviders
  Browser --> ApiClient
  Browser --> Sync
  Sync --> ApiClient
  Sync --> ClientSocket
  ApiClient --> API
  ClientSocket --> Hub
  Fixtures -. "tests" .-> Browser
```

The simulator publishes to `ballBus` only after its Prisma transaction resolves. The WebSocket hub registers a client for buffering before it reads a repeatable-read `lastSeq` high-water mark, then pages through persisted balls up to that mark. Live events received during replay are buffered, deduplicated against history, drained in sequence order, and followed by `sync_complete`. Match read requests also use repeatable-read transactions.

### Frontend synchronization boundary

The client has `/matches` and `/matches/:id`. `MatchCard`, `Scoreboard`, `Scorecard`, `DeliveryFeed`, `ChatPanel`, status panels, and the prediction panel render API-backed data. Authenticated fans can sign up or sign in, select one of the three next-over buckets, submit once for an eligible over, review their persisted predictions, and see match-scoped rankings. `leaderboard_update` frames refresh rankings without advancing the ball cursor. Chat uses the same fan session, loads public history in bounded pages, posts messages through REST, and merges live or reconnect-recovered frames by message ID. Shared tokens in `src/index.css` define the Midnight Teal palette: navbar and scoreboard `#102D32`, accent `#0D9488`, active controls `#0F766E`, page `#F1F5F4`, cards `#FFFFFF`, and scoreboard inner surfaces `#1C4146`. Cricket delivery markers and live/completed/connection statuses retain distinct semantic colours. Match detail keeps the scoreboard above mobile Live, Scorecard, and Commentary tabs; tab selection changes panel visibility while the parent synchronization session and panel state remain mounted. Below 1024px the detail panels use one column; wider layouts use a 60/40 scorecard/commentary arrangement. The Live panel shows the active over, its runs, and three recent deliveries. Commentary initially shows 15 deliveries and reveals more retained history without technical sequence counters in the heading. `src/data/fixtures.js` mirrors backend response contracts for automated tests; its completed `demo-classic` example is not a seeded database match and is never used as a runtime fallback.

The batting table uses Batter, R, B, 4s, 6s, and SR columns, with supported `Out`/`Not out` text under the player name, authoritative total, and run rate. Total extras are derived from innings runs minus all batting runs. The current response does not include an extras breakdown, maidens, or reliable did-not-bat participation; the UI omits those unsupported details. Fall of wickets is also omitted because the client retains only a bounded 50-delivery history and cannot claim a complete list. Bowling columns are Bowler, O, R, W, and ECO.

`src/lib/api.js` centralizes cancellable Fetch requests and validates the response shapes. `src/lib/matchSync.js` coordinates the REST snapshots, bounded history, and live events. `src/lib/matchConnection.js` owns the socket protocol, contiguous stream cursor, duplicate/gap handling, and bounded jittered reconnects. The delivery feed renders at most the newest 50 deliveries. The current-over strip uses backend over/ball fields, including repeated ball numbers for wides and no-balls. Required run rate uses legal balls and the simulator’s 120-ball innings limit; that limit is not returned by the API. Scorecard responses include dismissal counts but no dismissal type or definitive did-not-bat flag, so the UI does not invent either.

The backend event `over` is a one-based over counter, and `ball` is derived from legal balls, so illegal deliveries repeat the current ball number. The feed displays standard cricket notation as `(over - 1).ball`; the separate “Current over” heading remains ordinal.

Initial detail and scorecard requests may represent different commits. The client records their independent `lastSeq` values and starts the socket from the lower cursor. The stream replays every later delivery in order; each view applies an event only when its own watermark is older, so replay does not double-count state already represented by a newer snapshot. The ball-history response is merged into the commentary feed by `(matchId, seq)` and never changes score totals. If an event crosses an innings/cycle boundary or reaches an innings terminal condition, the client coalesces an authoritative snapshot refresh before applying further events. Older responses are ignored per view. `sync_complete.lastSeq` is verified by `MatchConnection`; it never advances a cursor by itself.

## Project structure

```text
.
├── .env.example
├── .gitignore
├── README.md
├── client/
│   ├── .gitignore
│   ├── .env.example
│   ├── .oxlintrc.json
│   ├── README.md
│   ├── index.html
│   ├── package.json
│   ├── package-lock.json
│   ├── public/
│   │   ├── favicon.svg
│   │   └── icons.svg
│   ├── vite.config.js
│   └── src/
│       ├── App.jsx
│       ├── App.css
│       ├── assets/
│       │   ├── hero.png
│       │   ├── react.svg
│       │   └── vite.svg
│       ├── index.css
│       ├── main.jsx
│       ├── components/
│       │   ├── AppHeader.jsx
│       │   ├── DeliveryFeed.jsx
│       │   ├── DeliveryIndicator.jsx
│       │   ├── MatchCard.jsx
│       │   ├── AskMatchPanel.jsx
│       │   ├── AskMatchPanel.test.jsx
│       │   ├── ChatPanel.jsx
│       │   ├── PredictionPanel.jsx
│       │   ├── Scoreboard.jsx
│       │   ├── ScorecardTables.jsx
│       │   ├── StatusIndicator.jsx
│       │   └── matchCentre.test.jsx
│       ├── data/
│       │   └── fixtures.js
│       ├── lib/
│       │   ├── api.js
│       │   ├── api.test.js
│       │   ├── askMatch.js
│       │   ├── authSession.js
│       │   ├── chat.js
│       │   ├── chat.test.js
│       │   ├── cricket.js
│       │   ├── cricket.test.js
│       │   ├── matchConnection.js
│       │   ├── matchConnection.test.js
│       │   ├── matchSync.js
│       │   ├── matchSync.test.js
│       │   ├── useMatchSync.js
│       │   └── useMatches.js
│       └── pages/
│           ├── MatchDetailPage.jsx
│           ├── MatchesPage.jsx
│           └── NotFoundPage.jsx
└── server/
    ├── .gitignore
    ├── package.json
    ├── package-lock.json
    ├── scripts/
    │   ├── verify-rest-load.mjs
    │   └── verify-websocket-load.mjs
    ├── prisma7.config.ts
    ├── prisma/
    │   ├── schema.prisma
    │   ├── seed.js
    │   └── migrations/
    │       ├── 20261222112424_init/migration.sql
    │       ├── 20261224190000_innings_summaries/migration.sql
    │       └── migration_lock.toml
    ├── src/
    │   ├── diagnostics.js
    │   ├── app.js
    │   ├── server.js
    │   ├── db/client.js
    │   ├── errors.js
    │   ├── logging.js
    │   ├── middleware/auth.js
    │   ├── routes/auth.js
    │   ├── routes/matches.js
    │   ├── services/aiCoordinator.js
    │   ├── services/aiService.js
    │   ├── services/askMatch.js
    │   ├── services/ballEvent.js
    │   ├── services/ballBus.js
    │   ├── services/commentaryQueue.js
    │   ├── services/commentaryPersistence.js
    │   ├── services/inningsSummary.js
    │   ├── services/sequence.js
    │   ├── services/websocketHub.js
    │   └── simulator/
    │       ├── runner.js
    │       ├── scoring.js
    │       └── state.js
    └── tests/
        ├── app.test.js
        ├── diagnostics.test.js
        ├── logging.test.js
        ├── matches.test.js
        ├── aiCoordinator.test.js
        ├── askMatch.test.js
        ├── inningsSummary.test.js
        ├── simulator.test.js
        ├── scoring.test.js
        ├── server.test.js
        └── websocket.test.js
```

Each app has its own `package.json` and lockfile. The root `.env.example` contains server-only variable names. `client/.env.example` contains optional public API/WebSocket origins and no secrets. Local `.env` files remain untracked.

## Prerequisites

- Node.js 22.12 or later in the 22.x LTS line and npm. Use a current patched 22.x release.
- A Supabase PostgreSQL project, or another reachable PostgreSQL database.
- Network access from the backend machine to the configured database.
- Git and a terminal.

## Environment variables

Copy the root `.env.example` to `server/.env` only if `server/.env` does not already exist. If it exists, update the required keys without overwriting other local settings. Keep all real values private.

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Runtime PostgreSQL connection used by Prisma’s `pg` adapter. Use the Supabase shared session pooler on port 5432 for IPv4-compatible pooled connections. |
| `DIRECT_URL` | Optional (recommended for migrations) | Prisma CLI connection. Use the direct endpoint if the machine supports IPv6 or the project has Supabase’s IPv4 add-on. On IPv4-only networks, use the session-pooler URL. If unset, Prisma falls back to `DATABASE_URL`, which must then be session mode. |
| `SUPABASE_CA_CERT_PATH` | Yes for verified Supabase TLS | Path relative to the server working directory for the root CA certificate downloaded from Supabase Database Settings → SSL Configuration. Keep the certificate in ignored `server/certs/`. |
| `JWT_SECRET` | Yes | Run `npm run jwt:init` from `server/` once per environment. Generates 48 random bytes in the private file without printing the key. Production rejects blank, template and short values. |
| `NODE_ENV` | Production | Set `production` on the server to enforce production checks and the 2,000/10,000 ms timing settings. |
| `PORT`, `BIND_HOST` | Host-specific | Use the assigned port or default `3000`. Production listens on `0.0.0.0` unless overridden. Bind to `127.0.0.1` behind local Caddy. |
| `TRUST_PROXY` | No | Defaults to `false`. Set `loopback` only when a trusted local reverse proxy handles all public traffic. |
| `BROWSER_ORIGINS` | Production | Exact HTTPS frontend origins for HTTP, preflight and WebSocket upgrades. Separate multiple origins with commas. Include any non-default port. Omit paths, trailing slashes and wildcards. |
| `DELIVERY_INTERVAL_MS` | No | Elapsed-time-aware target between simulator tick starts, including database transaction work. Defaults to `2000` ms; accepted range is `500`–`3000` ms. Database/network failures can still exceed the target and are reported by diagnostics. |
| `MATCH_INTERVAL_MS` | No | Minimum completed-match pause before the next `demo` cycle, in milliseconds. Defaults to `10000` with an accepted range of `500`–`10000`. |
| `DIAGNOSTICS_ENABLED` | No | Set to `true` for structured request, database, simulator, pool, and WebSocket timing logs. Disabled by default. |
| `DIAGNOSTICS_LOG_FILE` | No | Diagnostic JSONL path, relative to the backend working directory; defaults to `logs/diagnostics.jsonl`. The generated `server/logs/` directory is Git-ignored. |
| `ADMIN_EMAIL` | For seeding | Email for the seeded admin account. |
| `ADMIN_PASSWORD` | For seeding | Password for the seeded admin account. It is stored as an Argon2id hash. |
| `GEMINI_API_KEY` | No | Server-only Google AI Studio key for chat moderation. If unset or Gemini is unavailable, new messages stay pending for admin review and are not public. Obtain a key from [Google AI Studio](https://aistudio.google.com/api-keys) and put it only in `server/.env`; never use a `VITE_` variable. The default moderation model is `gemini-helium`. |
| `GROQ_API_KEY` | No | Server-only key for the reusable AI service. Obtain it from [Groq Console](https://console.groq.com/keys). |
| `OPENROUTER_API_KEY` | No | Server-only alternative-provider key. Obtain it from [OpenRouter](https://openrouter.ai/settings/keys). Free variants are selected without paid fallbacks. |
| `AI_PROVIDER` | No | Provider for future AI service calls: `groq` (default), `openrouter`, or `gemini`. This does not change the existing Gemini moderation configuration. |
| `AI_MODEL` | No | Exact model ID. Defaults to `openai/gpt-oss-20b`; only the service allowlist, OpenRouter `:free` variants, and `openrouter/free` are accepted. |
| `AI_TIMEOUT_MS` | No | Per-request timeout, default 8000 ms, bounded by the service to 60000 ms. |
| `AI_MAX_RETRIES` | No | Retry count for transient timeout/503/network errors, default 1 and capped at 2. HTTP 429 is not retried; it sets a provider cooldown. |
| `AI_RETRY_BASE_MS` | No | Exponential retry delay base, default 250 ms. |
| `AI_COOLDOWN_MAX_MS` | No | Maximum provider cooldown from 429 or exhausted transient failures, default 60000 ms. |
| `AI_PROVIDER_PROBE` | No | Set to `true` only when intentionally running one small text-generation probe with `verify:ai-providers`; it consumes provider quota. |
| `AI_COMMENTARY_GROQ_MODEL` | No | Groq primary model for commentary, default `openai/gpt-oss-20b`. |
| `AI_COMMENTARY_OPENROUTER_MODEL` | No | OpenRouter free fallback model for commentary, default `openrouter/free`. |
| `AI_REQUEST_QUEUE_CAPACITY` | No | Shared waiting-job capacity for interactive Q&A, live commentary and innings summaries, default 32 (capped at 256). |
| `AI_REQUEST_QUEUE_WAIT_MS` | No | Maximum time a queued AI request waits before receiving a safe failure/fallback, default 12000 ms (capped at 60000). |
| `AI_COMMENTARY_BATCH_SIZE` | No | Maximum deliveries per AI request, default 4 (bounded to 1–20). |
| `AI_COMMENTARY_FLUSH_MS` | No | Partial batch deadline, default 6500 ms (bounded to 0–30000). Provider and queue delays are additional. |
| `AI_COMMENTARY_CONCURRENCY` | No | Concurrent AI batches, default 1 (bounded to 1–8). |
| `AI_COMMENTARY_QUEUE_CAPACITY` | No | Pending plus in-flight delivery capacity, default 100 (bounded to 1–5000); overflow immediately uses a deterministic line. |
| `AI_COMMENTARY_RECOVERY_LIMIT` | No | Maximum unfinished deliveries in each recovery page. Defaults to 6 and is capped at 24. Restart scans process one page at a time through the initial sequence watermark. |
| `AI_INNINGS_SUMMARY_RECOVERY_PAGE_SIZE` | No | Completed unsummarized innings scanned per restart-recovery page, default 12 and capped at 100. |
| `VITE_API_BASE_URL` | Split hosting | Public HTTPS API origin without `/api`. Blank uses same-origin requests. |
| `VITE_WS_BASE_URL` | No | Public WSS or HTTPS origin without `/ws`. Blank derives the socket URL from the API or page. HTTPS requires WSS. |

For local development, leave both client values blank. Vite proxies `/api` and `/ws` to `http://127.0.0.1:3000`; set `KRIKBUZZ_DEV_PROXY_TARGET` in the shell only if the backend uses another local origin. In production, serve the API and frontend on one origin or set the two client variables to public service origins. HTTPS pages use `wss://` automatically.

For a split-origin deployment, copy `client/.env.example` to `client/.env.local` and set those public origins before building the client. Vite embeds `VITE_` values in the browser bundle, so do not put tokens, database URLs, passwords, or provider keys there.

In the Supabase Dashboard, open the project’s **Connect** dialog and copy the connection strings there. Use the **Session pooler** string on port `5432` for `DATABASE_URL`. For `DIRECT_URL`, use the **Direct connection** string only when IPv6 or the IPv4 add-on is available; otherwise use the session-pooler string as well. Add `sslmode=verify-full&sslrootcert=certs/supabase-ca.crt` to both URLs. Download the root CA certificate under **Database Settings → SSL Configuration** and save it as `server/certs/supabase-ca.crt`; set `SUPABASE_CA_CERT_PATH=certs/supabase-ca.crt`. The Prisma `pg` adapter loads that certificate and sets `ssl.rejectUnauthorized` to `true`; do not disable certificate verification. Percent-encode reserved characters in the database password. Do not use the transaction pooler for this persistent Node.js backend. Supabase documents `verify-full` as requiring its CA certificate for certificate and hostname verification ([SSL configuration](https://supabase.com/docs/guides/database/connecting-to-postgres#ssl)).

When diagnostics are enabled, the backend writes sanitized JSONL records to `server/logs/diagnostics.jsonl` when started from the `server/` directory. Records include route templates, request IDs, timings, Prisma codes/categories, pool counts, match IDs, sequence metadata and bounded commentary fallback categories. They omit SQL, query parameters, raw provider text, credentials, tokens and connection hosts. The file is local, created with owner-only permissions, and ignored by Git.

## Production deployment

**Phase 5.9 is prepared for a supervised deployment. No public service has been deployed.** Use the [step-by-step deployment guide](docs/deployment.md) and the [server environment template](deploy/server.env.example), [systemd service](deploy/krikbuzz.service) and [Caddyfile](deploy/Caddyfile).

1. Select a free VM near the Tokyo database and point an API hostname you control at it. Serve the static client on Cloudflare Pages. Build from `client/` with `npm ci` and `npm run build` using the public HTTPS API origin. Upload only `dist/`. Record the assigned HTTPS frontend origin.
2. On the VM, install Node.js 22.12+ within 22.x. From `server/` run `npm ci --include=dev`. Create a private `.env` from the deployment template, supply the exact frontend origin, existing verified database settings, CA and provider keys, then run `npm run jwt:init` once. Use a distinct production key.
3. Run `npm run db:generate`, `npm run db:status` and `npm run check:production`. The existing Supabase database has all four migrations. Skip migration deployment when current. Never reset or reseed the existing project.
4. Stop all previous simulators. Install one service and the HTTPS/WSS proxy as described in the guide. The service runs the same entry point as `npm start`. Check `/api/health`, `/matches/demo`, ordered reconnect and the real network timings. Keep exactly one backend running.

### Phase 5.9 verification and limitations

- **Startup and access.** An isolated TLS database accepted all four migrations. A repeated deploy had nothing to apply. A production-mode Windows smoke test verified dynamic ports, exact health JSON, allowed and denied browser origins, ten ordered socket deliveries, duplicate admin start rejection and a second process refused on another port. The SIGTERM handler was invoked through a test hook on Windows. The socket closed with 1001, the process exited cleanly and restart continued at the next sequence. Linux service management and public TLS still require a host check.
- **Existing Supabase project.** Four migration checksums matched, Prisma reported current and the persisted `demo` state passed the read-only preflight with temporary production settings. Two TLS sessions confirmed exclusion and handoff using a separate temporary advisory key. No Supabase records or migration history changed. The local JWT is set. The deployment still needs its own secret, real browser origin and production settings.
- **Fresh mixed regression.** In 99 seconds with isolated local PostgreSQL and delayed AI stubs, 50 clients received all 2,100 receipts for 42 deliveries alongside 701 HTTP requests. There were zero sequence errors, duplicates, transaction failures or threshold violations. Active intervals averaged 2,009.63 ms and peaked at 2,050.73 ms. P95 was 40.36 ms to commit, 24.51 ms from commit to receipt and 66.54 ms overall. Ten missed deliveries replayed in order. Shutdown left zero database sessions.
- **Commentary.** The [fallback investigation](docs/deployment.md#commentary-fallback-investigation) traced 253 of 289 earlier lines to validation, response format and provider failures. A reproducible rejection of valid dot-ball wording was fixed. Phase 5.9 made no live AI requests. Phase 5.10 below measured the revised pipeline.
- **Performance.** The earlier remote-database run missed three active cadence targets and four one-second delivery targets. Windows checks used a portable Node installation. Free VM availability, idle reclamation, database latency, provider limits and public browser performance remain deployment risks. Strict acceptance is open.

## Phase 5.10 live commentary verification

On 26 December 2026, one locked simulator appended 30 real `demo` deliveries (18,881–18,910) on Supabase. One loopback WebSocket client received all scores and commentary updates. The verifier matched every AI line to returned provider text by sequence, checked the stored players and outcome, and compared the persisted record with the socket frame. All 30 passed, including ten dots, two wickets and one wide. No score gaps, duplicates, transaction retries or pending rows were observed.

| Live evidence | AI lines | Deterministic fallback |
| --- | ---: | ---: |
| Phase 5.3.1, 289 deliveries, 50 clients | 36 (12.46%) | 253 (87.54%) |
| Phase 5.10, 30 deliveries, one client | 30 (100%) | 0 (0%) |

Groq completed eight requests (seven batches of four, one of two) with zero failures, rate limits, timeouts or rejected lines. OpenRouter was unnecessary and its fallback path was tested with mocks. Gemini received zero requests. Wording was repetitive. The sample sizes, clients and quota windows differ, so these runs cannot establish a sustained success rate.

| Timing in ms | Average | P95 | Maximum |
| --- | ---: | ---: | ---: |
| Active commit interval (29 intervals, no cycle pauses) | 1,982.30 | 2,051.04 | 2,087.67 |
| Generation to commit acknowledgement | 180.68 | 261.85 | 369.54 |
| Commit acknowledgement to score broadcast | 0.51 | 1.01 | 2.41 |
| Generation to score broadcast | 181.19 | 262.24 | 371.95 |
| Generation to score receipt | 183.47 | 267.09 | 374.37 |
| Commit acknowledgement to commentary generation | 3,806.05 | 6,827.08 | 6,971.85 |
| Commit acknowledgement to persisted commentary receipt | 4,217.20 | 6,981.98 | 7,132.69 |

Every score was broadcast before its commentary. Live requests completed between score updates. A separate fake-clock simulator regression held a four-ball provider request open while the fifth delivery committed and published on its two-second schedule. The earlier deployed-performance risks remain open.

At two-second pacing, the old one-second timer flushed every single delivery in a controlled fast-provider test. Four-ball batching with a 6,500 ms partial deadline reduced 30 requests to eight. The tradeoff is additional commentary delay. [Groq's free-plan limits](https://console.groq.com/docs/rate-limits) include daily caps and token limits shared with other AI work. The service still needs deterministic fallback for continuous play.

To repeat only when quota permits, stop other simulators and use the development configuration in `server/` with both provider keys. Ensure `AI_COMMENTARY_BATCH_SIZE=4`, `AI_COMMENTARY_FLUSH_MS=6500` and `AI_COMMENTARY_CONCURRENCY=1`. Existing environment files override defaults. Run `npm.cmd run verify:commentary-live -- --live` on Windows. This command **appends 30 deliveries to the configured database and spends free provider quota**. It waits for the final partial batch normally and writes sanitized timing diagnostics under ignored `server/logs/`.

## Free AI provider foundation

`server/src/services/aiService.js` provides a reusable server-only text generation interface for Groq, OpenRouter, and Gemini. Commentary, Ask the Match and innings summaries use Groq first and the OpenRouter free router as fallback. Ask and summaries send only server-derived candidate answer/highlight IDs to a model; the model cannot add or rewrite facts. Gemini is reserved for chat moderation, which keeps its current fail-closed behavior when the provider is unavailable.

For general future AI calls, select the provider with `AI_PROVIDER` and its exact model with `AI_MODEL`. Groq accepts only the explicit free-plan chat IDs `openai/gpt-oss-20b` and `openai/gpt-oss-120b`; OpenRouter accepts the free-only `openrouter/free` router or a model ID ending in `:free`; Gemini accepts only `gemini-helium` and `gemini-3.8-flash`. The service sends no paid fallback list. Provider calls use server-side keys, a bounded timeout, at most two transient retries, 429 cooldowns, safe response parsing, and in-memory request/token/quota-header counters. Those counters reset when the process restarts.

### Phase 4.2 commentary pipeline

After a persisted ball transaction commits, the existing score event is broadcast first. A microtask then enqueues the serialized event into a bounded queue. The simulator never awaits generation. Defaults are four deliveries per batch, a 6,500 ms partial batch deadline, one concurrent batch and 100 queued or in-flight deliveries. The `AI_COMMENTARY_*` variables above configure these limits.

The prompt includes sequence, player names, bat runs, extra count and type, wicket flag and innings runs. [Groq structured output](https://console.groq.com/docs/structured-outputs) requests a JSON object with one line per `seq`. Local checks reject duplicate or unknown sequence mappings and validate names, runs, extras and wickets. If Groq returns a partially invalid batch, the service keeps the valid lines and requests only the rejected deliveries once from free OpenRouter. If Groq is unavailable, OpenRouter receives the batch. The same factual checks apply to either provider. Unresolved deliveries receive a deterministic line labelled with a `fallbackReason`.

Validated AI results and deterministic fallback results are published on a separate in-process `commentaryBus` as `{ type: "commentary", matchId, seq, cycle, innings, over, ball, text, source, fallbackReason, createdAt }`. The persistence subscriber writes `Ball.commentary` and source metadata with an idempotent guarded update; it emits a WebSocket event only after the write succeeds. On startup, recovery takes a persisted sequence high-water mark, then scans unfinished balls in ascending bounded pages (default six rows per page). It drains generation and persistence for each page before reading the next, so restart backlog does not create an unbounded in-memory queue or delay simulator startup. Periodic recovery retries database persistence failures.

The existing `GET /api/matches/:id/balls` response now includes nullable `commentary`, `commentarySource`, `commentaryFallbackReason`, and `commentaryGeneratedAt` fields for each delivery. These fields are additive; the existing ball shape and `seq` semantics remain intact. WebSocket commentary uses a separate `commentary_update` frame, keyed by `(matchId, seq)`, and does not advance the delivery cursor. Reconnect URLs include `commentarySince`, a lower bound for the client's retained recent deliveries; replay is bounded to the latest 100 persisted commentary rows after that bound. Live updates can overlap replay and are deduplicated by the client.

The Commentary tab initially displays its existing deterministic delivery description. When a persisted AI result arrives, the matching delivery row is updated in place and marked `AI commentary`; deterministic results are marked `Data-based fallback`. React renders generated strings as text, not HTML.

### Phases 4.4–4.6 Ask the Match

`POST /api/matches/:id/ask` accepts a JSON `question` (3–300 trimmed characters) and returns `{ "answer": "..." }`. It is limited to five requests per minute per client IP in the current process. It defaults to the match's current cycle; a question naming `cycle N` selects that persisted cycle. One parameterized PostgreSQL query retrieves that cycle's teams, innings, players and stored deliveries. Scores, legal overs, run rates, boundaries, bowling figures, wickets, targets and results are calculated from those rows in server code.

For supported questions, the server first builds exact answer options from one persisted cycle snapshot. Statistics, including player wicket leaders, bowling figures, boundaries, rates and stored results, are calculated by backend code. Groq then selects one option verbatim; OpenRouter's free router is tried if Groq fails. Unknown or altered output is rejected and the exact deterministic option is returned. Repeated normalized questions are cached by match status, cycle and persisted `lastSeq`, so a new delivery cannot reuse a stale answer. Unsupported, unavailable, future-prediction and prompt-injection questions are refused before provider calls. Ask requests do not enter simulator transactions or the WebSocket delivery path.

The frontend exposes a labeled question form, keyboard submit, suggested questions, and empty/loading/answer/error states in the Commentary view. Its request uses an in-flight guard and abort cleanup; score synchronization, commentary, predictions and chat remain independently mounted while an answer is generated. A minimal read-only live check against the existing `demo` database row completed one Groq request with provider HTTP `200`; it did not write database rows or verify a browser session.

### Phases 4.7–4.8 reliability and final regression

Wicket-leader questions now aggregate persisted bowler wicket counts and return the leader(s), their bowling team and count. Team wickets-lost/taken questions remain separate. Bowling-figures questions list all participating bowlers in the selected innings with overs, runs, wickets and economy, or one named bowler when requested. Historical result questions use the stored second-innings result, including winner and margin when present. Unsupported or unavailable facts remain refused. Ask returns the exact server-calculated fact answer directly; it does not send user prose or use an LLM to select a value already computed by the backend.

Commentary still uses Groq first and free-only OpenRouter fallback. Provider 429, cooldown, timeout, unavailable-provider, malformed-output, queue-overflow and grounding failures are covered with mocked tests; each path has a deterministic, explicitly marked fallback. Persisted commentary recovery is idempotent and now scans ascending bounded pages to a fixed sequence high-water mark, draining each page before reading the next. This avoids truncating a restart backlog to only the newest six deliveries and does not hold simulator startup while recovery runs. Gemini moderation remains isolated and fail-closed to private admin review during provider failures.

### Phase 4.7 shared quota and reliability

Commentary, Q&A and summaries share one bounded provider request coordinator. It caps waiting requests, expires queued jobs, and prioritizes interactive Q&A over normal commentary and background summaries. Existing provider allowlists, timeout, bounded retries, rate-limit cooldowns and OpenRouter free-only routing remain in `aiService`. Commentary restart recovery deliberately publishes a labelled, deterministic stored-data fallback instead of spending provider quota on backlog. Live deliveries still use the normal AI queue and receive a grounded deterministic fallback on queue or provider failure. Summary jobs that fail persistence remain discoverable as unsummarized innings and are retried by bounded recovery pages after restart or a later retry scan. Gemini moderation continues to use its dedicated path and is not routed through the commentary/Q&A providers.

### Phase 4.9 innings summaries

After a committed delivery completes an innings, a microtask enqueues the match/cycle/innings key; neither generation nor persistence is awaited by the simulator. The worker reads the completed innings and its persisted balls, calculates score, legal overs, rate, top batter, leading wicket-taker, boundaries and extras, and derives 50/100-run batter milestones from ordered delivery progression when present. It offers only those grounded candidates to the model. A valid response must select exactly three distinct candidate IDs. Malformed output, unavailable providers, quota exhaustion and queue pressure produce exactly three data-based fallback highlights. A unique `(matchId, cycle, inningsNumber)` key and unique innings relation make settlement idempotent. A P2002 race reads the already persisted row. Summary persistence completes before the separate `innings_summary` event is published.

Match detail includes up to 40 recent persisted summaries. A WebSocket subscriber also receives those summaries during synchronization/reconnect, and live summary frames do not advance `since`, `lastSeq` or the ball cursor. REST and WebSocket overlaps are deduplicated by match/cycle/innings in the client. The Commentary feed labels summaries as `AI innings summary` or `Data-based fallback` and renders the three highlights as plain text.

The additive migration `20261224190000_innings_summaries` creates only the summary table, indexes and cascading relation; it does not alter or delete existing match records. Apply it with `(cd server && npm run db:deploy)` before starting this code against a database that has not applied the migration. Restart recovery scans completed innings without a summary in bounded pages. This is process-local generation with database idempotence; it does not coordinate multiple application replicas, and production multi-instance behavior has not been load-tested.

### Phase 4.10 verification

Phase 4.10 used mocked providers and Prisma fixtures to check answer selection, refusals, cache invalidation, queue priority and capacity, summary grounding and recovery, persistence before broadcast, WebSocket replay and client deduplication. At that point 184 backend tests across 18 files passed. The preceding frontend run passed 95 tests across 7 files, lint and the production build. Prisma validated the schema and confirmed all three migrations present at that time. This check made no additional live provider requests.

The additive migration `20261224190000_innings_summaries` is applied. The first CLI attempt returned only the generic sanitized message `Error: Schema engine error:`; it did not expose an inner cause and the failure could not be reproduced. Both configured migration/runtime connection modes were verified as session-pooler connections using `sslmode=verify-full`; verified-TLS PostgreSQL probes and Prisma runtime connection succeeded. The connected role had schema usage/create and the required foreign-key reference permission. Retrying `npm run db:deploy` applied the migration successfully. PostgreSQL inspection confirmed the JSONB highlights column, primary key, unique `(matchId, cycle, inningsNumber)` and `inningsId` indexes, `(matchId, cycle)` index, cascading foreign key to `Innings`, and a successful migration ledger row.

Live database verification returned HTTP 200 from `GET /api/matches/demo` and included persisted innings summaries. A WebSocket reconnect replay returned the matching `innings_summary` payload with three highlights and no delivery `seq`, so it does not advance the ball cursor. A controlled one-item `recover()` worker check against an existing completed demo innings persisted exactly three `fallback` highlights with `fallbackReason: restart_recovery`; it made zero AI-provider calls. This exercised the recovery service against PostgreSQL, but did not restart the running backend or simulator. The checks used an ephemeral HTTP/WebSocket harness and did not change existing match/delivery records. The migration itself is additive; the summary rows are new records for existing completed innings.

#### Phase 4.3 verification

The additive commentary metadata migration was applied with `npm run db:deploy`; it adds nullable source, fallback-reason, and generation-time columns to `Ball`, with no backfill or existing-row deletion. The live `verify:commentary-e2e` check used the existing local backend and running `demo` simulator. It observed delivery sequence `16916` in cycle `71`, verified an AI-sourced commentary row in PostgreSQL, and received the matching `commentary_update` frame. The verifier creates no test rows and makes no direct commentary writes.

The backend suite passes 155 tests across 15 files; the frontend suite passes 85 tests across 6 files; frontend lint and production build pass. This was a minimal single-delivery provider/E2E check, not a cadence or latency benchmark. During the short live window, persisted-delivery gaps above three seconds were still observed alongside slow remote database transactions. The run does not establish the cause or sustained cadence compliance; commentary persistence is asynchronous and uses one bounded writer. The one-second multi-client delivery requirement remains unverified by this check.

Read-only minimal live verification against one existing persisted `demo` delivery (no rows are created or changed):

```bash
(cd server && npm run verify:commentary-ai)
```

The command makes one Groq generation request (subject to the provider service's bounded transient retry policy), validates the result against the stored event sequence and grounding rules, and prints the resulting line and sequence. It does not call Gemini or the OpenRouter fallback.

With the migrated backend already running once on port 3000, observe one real simulator delivery through generation, database persistence, and WebSocket delivery:

```bash
(cd server && npm run verify:commentary-e2e)
```

This verifier makes no test records or direct commentary writes. The running simulator and configured AI provider continue their normal operation; the script waits at most 30 seconds and verifies the received frame against the corresponding persisted `Ball` row. It may observe an AI line or a deterministic fallback if provider quota/network conditions require it.

Check current model availability without generating text:

```bash
(cd server && npm run verify:ai-providers)
```

For one minimal text request to the configured provider, explicitly opt in:

```bash
(cd server && AI_PROVIDER_PROBE=true npm run verify:ai-providers)
```

The probe consumes provider quota. The script prints public model IDs and sanitized statuses/latencies only; it does not print keys or provider response bodies.

Provider limits are account-dependent and can change. As checked on 2026-12-24, Groq's Free Plan table listed `openai/gpt-oss-20b` and `openai/gpt-oss-120b` at 10 RPM, 100 RPD, 8K TPM, and 200K TPD; Groq says the account Limits page is authoritative and headers report remaining quota ([models](https://console.groq.com/docs/models), [rate limits](https://console.groq.com/docs/rate-limits)). OpenRouter's free `:free` variants are documented at 20 RPM and 50 requests/day without qualifying purchased credits; failed attempts count, and usage remains model-priced at $0 ([free model FAQ](https://openrouter.ai/collections/free-models), [free router](https://openrouter.ai/docs/cookbook/get-started/free-models-router-playground)). Gemini free-tier quotas vary by model and project; the configured-key catalog confirms model IDs, not remaining quota or free-tier eligibility, so check the [current model pricing](https://ai.google.dev/gemini-api/docs/pricing) and [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits). No fixed provider SLA is assumed.

The service restricts model IDs to each provider's documented free offering, but provider APIs do not expose a reliable cross-provider billing-tier check. To guarantee zero-cost inference, keep the Groq organization and Gemini project on their free tiers; an account upgrade can make the same model ID billable. OpenRouter `:free` variants and its free router are explicitly zero-priced. The verifier discovers IDs and current metadata but does not inspect billing settings.

Configured-key discovery on 2026-12-24 returned HTTP 200 from all three model catalogs. Groq listed both allowlisted IDs; one minimal `openai/gpt-oss-20b` generation returned HTTP 200 in 605 ms. The OpenRouter catalog exposed 14 zero-price `:free` entries; a single minimal request to one listed free variant returned HTTP 429 in 763 ms, so no second attempt was made. Gemini listed `gemini-helium` and `gemini-3.8-flash`; the existing `gemini-helium` moderation success evidence was reused and no extra Gemini generation request was sent in this phase. These are point-in-time provider checks, not availability guarantees.

## Local installation

From the parent directory where you want the checkout, clone the configured GitHub repository, then continue from its root:

```bash
git clone https://github.com/Sarfaraz-123/krikbuzz-live.git
cd krikbuzz-live
```

From the repository root, install each app’s locked dependencies. The subshells leave the terminal at the repository root:

```bash
(cd client && npm ci)
(cd server && npm ci)
```

From the repository root, create the local server environment file only if it is missing:

```bash
if [ ! -f server/.env ]; then cp .env.example server/.env; fi
```

Edit `server/.env` privately with the database and admin settings from the table above. To enable automatic chat moderation, add the Gemini key from [Google AI Studio](https://aistudio.google.com/api-keys) as `GEMINI_API_KEY` in this server-only file. Do not paste credentials into the README, source code, or client environment.

## Database setup, migrations, and seeding

**Fresh development databases only.** The commands below create local development state. For an existing Supabase database, follow the [production migration checks](docs/deployment.md#check-the-existing-database) and skip seeding.

```bash
(cd server && npx prisma validate --config prisma7.config.ts)
(cd server && npm run db:generate)
(cd server && npm run db:migrate)
(cd server && npm run seed)
```

The migration creates the current schema. The seed is repeatable and upserts the admin, teams, and players; it preserves an existing demo match state and refuses to initialize a match that has deliveries but no simulator state. The public match ID is `demo`.

From `server/`, `npm run db:deploy` applies committed migrations without creating a development migration.

## Run the apps

After seeding, start the backend and client in separate terminals. Run each command from the repository root:

```bash
(cd server && npm run dev)
```

```bash
(cd client && npm run dev)
```

The backend uses port `3000` unless `PORT` is set. Vite proxies `/api` and `/ws` to that backend by default and prints its client URL in the terminal. For another backend origin, set `KRIKBUZZ_DEV_PROXY_TARGET` before starting Vite.

## API endpoints

The backend defaults to port `3000`. These are the HTTP routes currently registered:

| Method and path | Purpose | Access |
| --- | --- | --- |
| `GET /api/health` | Health check. Exact response: `{"status":"ok"}`. | Public |
| `POST /api/auth/signup` | Fields: `email`, `password`, and `name`. Creates a fan account and returns a token plus `id`, `name`, and `role`; does not return the password hash. | Public |
| `POST /api/auth/login` | Fields: `email` and `password`. Returns a JWT plus `id`, `name`, and `role` on success. | Public |
| `GET /api/matches` | Returns `{ "matches": [...] }` with persisted match/team summaries, the current-cycle scoreboard when an innings exists, and each match’s `lastSeq`. | Public |
| `GET /api/matches/:id` | Returns match metadata, teams, current-cycle innings, the current scoreboard, and `lastSeq`; also includes `recentCycleSummaries` and `nextCycleAt` for completed-result presentation. Returns `404` if the match does not exist. | Public |
| `GET /api/matches/:id/scorecard` | Returns match status, current cycle, `lastSeq`, innings and batting/bowling figures aggregated from persisted deliveries. Returns `404` if the match does not exist. | Public |
| `GET /api/matches/:id/balls?since=<seq>` | Returns `{ "balls": [...] }` in ascending sequence order, strictly after the non-negative integer `since`. Each delivery also has nullable persisted commentary and source metadata. `since` defaults to `0`; an existing match with no later deliveries returns an empty array. Returns `400` for an invalid cursor and `404` for an unknown match. | Public |
| `POST /api/matches/:id/predictions` | JSON body: `{ "innings": 1, "over": 2, "bucket": "0-5" }`; requires a bearer token. Accepts one prediction per authenticated user, innings and over before the target over starts. Returns the created unsettled prediction with `201`; returns `409` when the window is closed or a prediction already exists. | Authenticated |
| `GET /api/matches/:id/predictions` | Returns the authenticated user’s persisted prediction history with pending/settled status, predicted bucket, actual runs and bucket when available, and points. | Authenticated |
| `GET /api/matches/:id/leaderboard` | Returns match-scoped points and rankings for users with at least one prediction, across all innings and cycles. Equal points share standard competition ranks (for example, `1, 1, 3`). Pending picks count as zero until settled. | Public |
| `POST /api/matches/:id/ask` | JSON body `{ "question": "Who is the top scorer?" }`; returns `{ "answer": "..." }`. Questions are trimmed and limited to 3–300 characters; each client IP can make at most 5 requests per minute. Unsupported, predictive and prompt-injection requests are refused. Returns `404` for an unknown match and `429` when rate limited. | Public |
| `GET /api/matches/:id/chat?limit=<n>&beforeId=<id>` | Returns up to 100 approved public messages in chronological order. `beforeId` pages older messages; `afterId` retrieves missed messages after reconnect. The default page size is 50. | Public |
| `POST /api/matches/:id/chat` | JSON body `{ "text": "Nice shot!" }`; trims and accepts 1–500 non-whitespace characters. Gemini checks the text before persistence: safe messages are persisted as `approved` and then published; abusive messages return `422` without persistence; uncertain results, missing credentials, timeouts, quota exhaustion, or provider failures persist as `pending` for admin review and remain private. Limits each fan to 5 messages per rolling 10 seconds per backend process; returns `429` with `Retry-After` when exceeded. | Fan bearer token |
| `GET /api/matches/:id/chat/moderation?limit=<n>&beforeId=<id>` | Returns a bounded page of pending messages for moderator review. | Admin bearer token |
| `PATCH /api/matches/:id/chat/:messageId/moderation` | JSON body `{ "action": "approve" }` or `{ "action": "reject" }`. Approval publishes the persisted approved message once; rejection keeps it out of public history and events. Conflicting repeat decisions return `409`. | Admin bearer token |
| `POST /api/matches/:id/simulate` | Starts the in-process simulator and returns `202` with `status` and `matchId`; returns `409` if that match’s simulator is already running. | Bearer token with admin role |

The prediction request must name the active innings and its currently open next over (1–20). Once any delivery in that over is persisted, including a wide or no-ball, submissions for it are locked. The database unique constraint prevents duplicate user/innings/over entries, including concurrent submissions. At over completion, persisted batter runs plus extras determine the bucket: exact bucket earns 10 points, an adjacent bucket earns 3, and a non-adjacent bucket earns 0. Settlement is idempotent and committed in the same simulator transaction as the over-ending delivery and score update. If an innings ends before a previously predicted over is played, that unsettled prediction is closed for zero points and its actual result is returned as unavailable. Leaderboard points are aggregated from persisted prediction points; rankings are match-specific across cycles and tied scores share competition ranks. This rank style and cross-cycle scope are implementation choices because the brief only says “current rankings.”

When settlement changes points, connected sockets subscribed to that match receive a separate `leaderboard_update` frame after the database transaction commits. This lifecycle notification is not a ball delivery and does not advance the match-wide `seq` cursor. A reconnecting client should fetch `GET /api/matches/:id/leaderboard` for the latest snapshot; delivery replay remains unchanged.

Example leaderboard frame:

```json
{
  "type": "leaderboard_update",
  "matchId": "demo",
  "cycle": 2,
  "innings": 1,
  "over": 4,
  "lastSeq": 87,
  "leaderboard": [
    { "rank": 1, "user": { "id": 7, "name": "Fan" }, "points": 10, "predictions": 1 }
  ]
}
```

The server automatically starts the seeded `demo` simulator. A second start in that process returns `409`. The two-second tick schedule includes database time. After the second innings, the API and scorecard expose the result for `MATCH_INTERVAL_MS` (10 seconds by default) before the next cycle starts. Measure both active-play cadence and the time to resume after the pause.

Chat uses `GET /api/matches/:id/chat` for approved bounded history and `beforeId` for older pages. On reconnect, the browser requests messages after its last received chat-message ID and merges REST recovery with approved live frames by message ID. Chat message IDs are independent from the global delivery `seq` and never advance it. Gemini safe decisions are approved automatically; messages needing review remain pending until an admin approves them. Rejected and pending messages are not returned publicly or broadcast. Messages are rendered as plain text in the client. Moderation runs before any database write and outside simulator transactions.

### WebSocket delivery stream

The WebSocket upgrade uses the same HTTP server and port as the HTTP API. Connect with a WebSocket client to:

```text
ws://localhost:3000/ws?matchId=demo&since=0&commentarySince=0
ws://localhost:3000/ws?matchId=demo&since=12&commentarySince=20
```

`matchId` and `since` are required. For a first connection use `since=0`; a reconnect should pass the last delivery sequence the client successfully processed. The cursor must be a non-negative database integer no greater than the match’s current `lastSeq`. `commentarySince` is optional and independent: it asks for persisted commentary updates with delivery sequence greater than that lower bound, limited to the latest 100 rows. The browser derives this from the oldest retained delivery, not from its ball stream cursor.

The server registers the upgraded socket for buffering before it reads the replay boundary. A single match-head query captures `headSeq`, after which the server acknowledges and begins replay:

```json
{"type":"subscribed","matchId":"demo","since":12,"headSeq":25,"replay":"in_progress"}
```

Persisted deliveries with `since < seq <= headSeq` are sent in ascending order in batches of 100. The hub buffers post-boundary live events while replay is read and sent. It discards buffered events covered by the replay boundary, then drains later buffered events in ascending order. It sends `sync_complete` immediately before switching to live mode:

```json
{"type":"sync_complete","matchId":"demo","lastSeq":28}
```

Every delivery is sent as a `type: "ball"` message using the same serializer as the REST ball-history response:

```json
{
  "type": "ball",
  "matchId": "demo",
  "seq": 26,
  "cycle": 1,
  "innings": 1,
  "over": 5,
  "ball": 2,
  "batsman": { "id": 1, "name": "Batter" },
  "nonStriker": { "id": 2, "name": "Partner" },
  "bowler": { "id": 3, "name": "Bowler" },
  "batRuns": 1,
  "extras": 0,
  "extraType": null,
  "runs": 1,
  "isLegal": true,
  "isWicket": false,
  "totalRuns": 41,
  "totalWickets": 1,
  "legalBalls": 26,
  "committedAt": "2026-12-22T12:00:00.000Z"
}
```

Persisted commentary is sent separately and may arrive before or after its corresponding ball frame during replay/reconnect. Clients associate it by `matchId` and `seq`; duplicate or out-of-order commentary frames do not alter the delivery cursor. Example:

```json
{
  "type": "commentary_update",
  "matchId": "demo",
  "seq": 28,
  "cycle": 1,
  "innings": 2,
  "over": 4,
  "ball": 4,
  "commentary": {
    "text": "A single.",
    "source": "ai",
    "fallbackReason": null,
    "generatedAt": "2026-12-24T12:00:00.000Z"
  }
}
```

The serialized `over` field is one-based. The frontend displays it as `(over - 1).ball`, while leaving the ordinal “Current over” heading unchanged. `ball` is based on legal deliveries, so a wide or no-ball repeats that number.

Innings summaries are sent as a separate, non-sequenced frame after their database row is committed. They do not increment the ball cursor:

```json
{
  "type": "innings_summary",
  "matchId": "demo",
  "cycle": 1,
  "innings": 1,
  "highlights": ["...", "...", "..."],
  "source": "ai",
  "fallbackReason": null,
  "generatedAt": "2026-12-24T12:00:00.000Z"
}
```

On subscription, the hub replays up to 40 stored summaries independently of ball replay. A summary can overlap its match-detail snapshot or a newly broadcast summary; clients upsert by `(matchId, cycle, innings)`.

The browser transport explicitly accepts `ball`, `subscribed`, `sync_complete`, `commentary_update`, `commentary_sync_error`, `innings_summary`, `innings_summary_sync_error`, `chat_message`, `leaderboard_update`, and server `error` frames. Commentary, summaries, chat, leaderboard and their recovery notices never advance the delivery cursor. Summary replay failure falls back to refreshing the authoritative match-detail snapshot without reconnecting the score stream. An unknown extension frame is ignored only when it carries `"critical": false`; an unmarked or critical unknown frame remains a protocol error and triggers the normal recovery path.

The subscription boundary closes the setup race: events committed before the high-water snapshot are in history; events committed after it are buffered because the socket is already registered. Duplicate overlap is removed by sequence. The process shares a single-flight match-head lookup for simultaneous subscriptions and caches up to 1,000 recent committed event payloads per match; older replay ranges fall back to ordered database batches. The hub does not skip gaps: a missing historical or live sequence produces a `sequence_gap` error and closes that connection with code `1011`, allowing the client to retry from its last processed cursor. Client text messages receive an `unsupported_message` error and close with code `1008`.

Invalid connection parameters are rejected before upgrade with HTTP `400`; an unknown match gets `404`; a database lookup failure gets `503`. A cursor ahead of `lastSeq` gets `400`. Replay database failures return a generic `replay_failed` frame and close with code `1011`. The per-client live-during-replay buffer is bounded to 256 KiB or 1,000 events; overflow closes with code `1013` so the client can retry from its last processed cursor. Replay queries use bounded 100-row pages and are not silently truncated. The server pings clients every 30 seconds, removes disconnected or failed clients, and closes clients whose outgoing buffer exceeds 256 KiB. Shutdown removes the bus listener and closes WebSocket clients.

### Browser WebSocket client utility

`src/lib/matchConnection.js` is used by the match detail page through `MatchSyncSession`. The utility:

- accepts a match ID, starting cursor, configurable WebSocket URL/factory, injectable WebSocket constructor and timers, and `onBall`, state, message, and error callbacks;
- enters `connecting`, `synchronizing`, `connected`, `reconnecting`, and `disconnected` states from protocol frames;
- serializes ball processing and advances its match-wide cursor only after `onBall` resolves successfully;
- drops duplicate/stale events, detects gaps, and reconnects from the unchanged cursor; innings and cycle transitions do not reset the cursor;
- verifies `sync_complete.lastSeq` equals its processed cursor and never advances the cursor based on that acknowledgement alone;
- uses full-jitter exponential backoff, starting at 500 ms and capped at 30 seconds, with eight retries before entering `disconnected`;
- stops retrying on permanent `invalid_cursor`, `match_not_found`, and `unsupported_message` server errors;
- clears timers and removes event handlers on `stop()`. A component can create it in an effect and call `stop()` in cleanup, including React StrictMode setup/cleanup cycles.

The server rejects a future cursor before WebSocket upgrade with HTTP `400`, which a browser WebSocket does not expose as an error frame. That transport failure is retried up to the utility limit, then enters `disconnected`; the caller can reset with `resetCursor(0)` and explicitly call `start()`.

The utility is tested with controlled sockets and timers. A future cursor is rejected before WebSocket upgrade; browser WebSocket APIs do not expose the HTTP status, so transient retries eventually reach `disconnected`. The page offers a manual retry that refetches authoritative snapshots and starts from the lower current watermark.

## Testing

### Day 5 mixed load and restart checks

**26 December 2026 · Windows · local verification only.** The measured window lasted 99.01 seconds after restart. The backend, clients and TLS-verified PostgreSQL ran on one machine. There were no external AI calls. The 12 setup deliveries and the planned process restart precede the measured window.

| Phase | Result | Evidence |
| --- | --- | --- |
| 5.4 Concurrent load | PASS locally | 42 persisted deliveries, 2,100 matching receipts across 50 continuous sockets and 701 successful HTTP requests during load. All 50 clients also received three approved chats, three leaderboard updates, four summaries and commentary for every stored ball. |
| 5.5 Latency | PASS locally | The active intervals and end-to-end receipts stayed within the local thresholds. Deployed acceptance is pending. |
| 5.6 Recovery | PASS locally | The restarted backend resumed at sequence 13 with the first innings saved at 4/10 after 12 legal balls. Workers recovered all 12 missing lines and one summary. No gaps, duplicates, order errors, score mismatches or socket errors occurred. |
| 5.7 Security and errors | PARTIAL at that checkpoint | Authorization, request bounds, moderation, rate limits, origin checks and failure handling passed regression tests. Phase 5.9 subsequently initialized the private local JWT secret. The final production origin is pending. |
| 5.8 Resources and regression | PASS locally | All 55 sockets detached, including the reconnect and replay clients. Shutdown left zero active timers and zero test database sessions. All 302 tests, lint, production build and Prisma validation passed. Supabase reported all four migrations current. |

| Timing (ms) | Samples | Min | Mean | P95 | Max | Violations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Active commit interval | 39 | 1,961.31 | 2,007.10 | 2,050.42 | 2,068.43 | 0 over 3,000 |
| Generation to commit acknowledgement | 42 | 5.81 | 25.91 | 56.29 | 77.18 | 0 over 1,000 |
| Commit acknowledgement to receipt | 2,100 | 3.28 | 13.60 | 24.94 | 51.86 | 0 over 1,000 |
| Generation to receipt | 2,100 | 13.71 | 39.51 | 78.54 | 101.52 | 0 over 1,000 |

The two cycle gaps measured 10,092.91 and 10,078.06 ms, each including 10,000 ms of intentional waiting. No other interval exceeded three seconds. There were zero transaction failures or retries.

- **Concurrent work.** The HTTP count includes 689 reads, three predictions, three chat submissions, three admin approvals and three Ask requests. An additional 6 requests covered setup and final checks. The three predictions settled for 30 points. Scoring published 39 deliveries while a provider stub was busy and 3 while an Ask response was outstanding. All 42 new commentary lines used fallback by design. The earlier [live-provider fallback rate](docs/phase-5.3.1.md) was 87.54%.
- **Replay.** The frontend connection replayed 11–13 across restart, 23–25 across a cycle and 35–37 across innings. A separate dropped connection prompted exactly one automatic reconnect. A final independent replay delivered the last ten balls in order.
- **Resources.** Sampled peaks were 2/32 queued AI requests, 4/100 outstanding commentary deliveries and 1/48 summary jobs. Queues drained without overflow. The application pool reached 10 sessions. Scoring checkout peaked at 0.75 ms. The benchmark also used an independent database probe. Combined server and client heap usage went from 34 MiB to a sampled peak of 54 MiB and 33 MiB after shutdown and garbage collection. Resident memory went from 121 to 138 to 129 MiB. A separate mock-database check synchronized and detached ten groups of 50 sockets. Post-collection heap measured 10.54 MiB after the first group and 10.68 MiB after the last. These short checks cannot establish long-term memory stability.
- **Security.** Regression tests cover role checks, expired tokens, chat and Ask limits, moderation failures, rejected WebSocket subscriptions, database errors and provider failures. Invalid JSON now returns 400 and oversized bodies return 413. Chat IDs are bounded to the database integer range. HTTP and WebSocket requests share an optional origin list. Shutdown now removes the process signal handlers. Scans found no configured credentials in project files or the client build.
- **Deployment gate.** A separate read-only sample of 30 warm Supabase queries averaged 208.64 ms with P95 254.35 ms and maximum 304.83 ms. This measures query round trips only. The previous Supabase run missed three cadence and four latency targets. Verify both limits on the deployed host with the real network, browser rendering and provider behavior. Set a private JWT secret, configure trusted browser origins and review proxy and authentication throttling before public exposure.

#### Reproduce the local run

Run `npm.cmd run verify:day5` from `server` with Node.js 22 and a **local PostgreSQL test cluster** listening on `127.0.0.1`. Set `DAY5_PG_PORT`, `DAY5_PG_USER`, `DAY5_PG_PASSWORD` and `DAY5_PG_CA` privately in the shell. The test role needs permission to create a database. The CA file must verify the loopback server certificate. Keep the machine awake for the full run.

The launcher creates a uniquely named local database, applies the repository SQL there and seeds a fresh `demo`. It leaves that test database in place. Each run uses temporary accounts and a process-only JWT secret. It ignores the private server environment file and makes no provider requests. The regular `benchmark:live` commands below **do write to the configured database**.

1. A first backend process runs a two-over innings with commentary and summary workers paused. A client disconnects at delivery 10. The process stops after persisting delivery 12.
2. A second backend process checks the saved score and pending rows. It runs the existing live benchmark with 50 continuous observers, plus one client running the frontend `MatchConnection` code. Scripted deliveries force transitions at the normal two-second target and ten-second match pause.
3. The test sends concurrent HTTP requests once per second, submits predictions, asks score questions, checks that unmoderated messages stay private and approves them through the admin endpoint. A delayed provider stub fails after 2.4 seconds. The real AI queues, deterministic fallback, persistence, WebSocket broadcasts and recovery workers remain active.
4. The test checks ordered replay after interruptions, settlement and rankings, control frames on every continuous connection, queue drainage, socket cleanup, active timers and PostgreSQL sessions. Files under `server/logs` contain local diagnostics. Keep them out of Git.

### Phase 5.3.1 timing checks on Windows

**Strict performance acceptance remains open.** The ten-minute run with live providers persisted 289 deliveries without transaction failures. All 50 loopback clients received each delivery once and in order. The two planned ten-second pauses are reported separately in the [benchmark report](docs/phase-5.3.1.md).

| Measurement | P95 | Maximum | Over target |
| --- | ---: | ---: | --- |
| Active commit interval | 2,296.18 ms | 3,706.95 ms | 3 of 286 intervals over 3 seconds |
| Generation to client receipt | 580.43 ms | 1,875.96 ms | 4 of 289 deliveries over 1 second, affecting 200 of 14,450 receipts |

The remote database path accounted for most of the delay. An independent warm query took up to 1,362.05 ms. Once the database acknowledged a commit, clients received the score within 23.21 ms. Commentary used deterministic fallback for 253 of 289 deliveries (87.54%). The run measured local WebSocket receipt and did not cover browser rendering or public networks.

The verification machine used portable Node.js 22.24.0 and npm 10.9.9 outside the repository. Neither was on the default Windows PATH. Make Node.js 22 available in the shell and set a private `JWT_SECRET` before starting the server. Windows Application Control blocked the locked Oxlint 1.99 native binding. The successful lint check used 1.98.

Run these commands from the repository root with Node 22 and the private server configuration in place. Each command starts its own loopback server, appends real deliveries to `demo`, and stops the server at the end. Run only one against the database at a time. The last command uses the configured AI providers if available.

```powershell
Set-Location server
.\scripts\benchmark-live.ps1 simulator 45 5
.\scripts\benchmark-live.ps1 recovery 45 5
.\scripts\benchmark-live.ps1 normal 600 50
```

The PowerShell wrapper requests system availability only while the command runs. It releases that request on exit and leaves power settings unchanged. Where PowerShell scripts are restricted, use `npm.cmd run benchmark:live -- normal 600 50` and keep the host awake for the full run.

The arguments select the mode, duration in seconds and number of clients. The simulator control skips the workers. The recovery control processes unfinished records without generating new live commentary or summaries. The normal run enables both live work and recovery, including the usual deterministic fallback. Each scan fixes its upper bound at startup. Historical commentary uses a joined read and a conditional batch update. Commentary batches and summary jobs share a throttle and defer to scoring and queued database requests.

Each run writes an individual JSON report and redacted JSONL diagnostics in `server/logs`. Observers synchronize before scoring starts. Timings use the same machine's monotonic clock. The report compares client sequences and scores to persisted rows and checks a separate replay from up to ten deliveries behind the final head. Any missed, duplicate, out-of-order or mismatched delivery, failed transaction, or timing violation fails the check. The report retains full cycle gaps and subtracts only the configured pause when checking for excess delay. Innings changes count as active play.

Ordinary deliveries use one PostgreSQL statement with an implicit commit. The database locks the match, checks its sequence and saved state, updates the innings and match, inserts the ball and settles completed overs atomically. The first delivery after an innings change, innings completion and reconciliation use an explicit transaction. This lets the simulator see concurrent predictions before closing any unplayed overs. Lost acknowledgements require a fresh locked read and matching persisted ball before publication. Only committed deliveries reach the socket hub. Leaderboard reads and AI work follow the score broadcast.

`atomicIncludingCommitMs` includes the database round trip and implicit commit. Explicit transaction timings separate pool checkout, acquisition including BEGIN, lock/read, write and commit acknowledgement. PostgreSQL clock samples show elapsed time through the lock and write inside the statement. The independent warm `SELECT 1` round trip includes driver, transport, pooler and database overhead. `Ball.createdAt` records transaction start, so the benchmark also reports those intervals separately from commit acknowledgements.

### Test suites and integration checks

From the repository root, run the backend tests and, when a configured live database is available, the chat integration check:

```bash
(cd server && npm test)
(cd server && npm run verify:chat-db)
(cd server && npm run verify:chat-gemini)
(cd server && RUN_PREDICTIONS_DB_VERIFY=1 npm run verify:predictions-db)
(cd server && npm run verify:delivery-cadence)
```

The chat database verification requires the existing database, `JWT_SECRET`, and seeded `demo` match. It creates uniquely named temporary users and messages on `demo`, verifies email format/normalization/password hashing/case-insensitive `409`, fan/admin authorization, pending/public visibility, rate limiting, approval/rejection, and publication, then deletes only those temporary users and their messages in a cleanup path. It injects an uncertain classification to exercise the manual-review path and does not change match, simulator, ball, or prediction rows. `verify:chat-gemini` skips safely if `GEMINI_API_KEY` is absent; with a key, it sends a safe sample and, if the safe call succeeds, a clear-threat sample through the real Gemini-backed API. It removes only its temporary user/messages. Gemini availability and quota are external dependencies. The prediction database verification creates a uniquely named temporary match and temporary fan records, signs up one additional fan through the auth API, verifies that same bearer token on prediction and chat routes, carries prediction windows and settlement across a second innings and a new cycle, checks full history and points, and receives each leaderboard update over the test WebSocket. It removes the temporary match and users in cleanup and does not touch the seeded `demo` match.

From the repository root, run the client checks:

```bash
(cd client && npm run test)
(cd client && npm run lint)
(cd client && npm run build)
```

Install backend dependencies before running the client tests; the client test script reuses `server/node_modules/vitest` rather than adding a second Vitest dependency.

Automated backend tests cover moderation authorization, message validation/rate limiting, Gemini decisions/fail-closed behavior, and approved-only WebSocket events. Frontend tests cover moderator queue actions and rate-limit feedback. `verify:chat-db` exercises authenticated chat, moderation, and account handling against the configured database using isolated temporary records. The cadence command uses one existing running server and reports same-host monotonic client receipt gaps for newly persisted WebSocket deliveries. Do not start another backend to run it. These checks do not replace deployed-network or large multi-client checks.

### Day 3 / Phase 3.8 verification

At the Day 3 / Phase 3.8 checkpoint, the report recorded 146 backend tests across 14 files and 81 frontend tests across 6 files. Current workspace test totals are listed in the Automated checks row above. `verify:chat-db` passed against Supabase, including account normalization, shared fan/admin bearer-token authorization, rate limiting, private pending messages, and admin approval/rejection. `verify:predictions-db` passed against a temporary match: a signup-issued fan token accessed both prediction and chat routes; a pending chat message stayed out of public history; prediction locking and settlement held; prediction history and leaderboard totals remained correct across first-to-second innings and cycle 2; and each settled over produced an ordered live `leaderboard_update`. The script removed its temporary match and four users. Existing Gemini live moderation evidence was reused; its verification was not repeated in Phase 4.2.

The browser cross-panel session flow and desktop/mobile viewports were not manually exercised in this run. The container has no configured browser automation harness, and the application backend was not running; no simulator was started for this check. Existing component and sync tests cover loading, empty, error, pending, locked/disabled, reconnect, deduplication, and innings/cycle state. A live test that proves persisted score advancement while prediction/chat/moderation requests overlap remains outstanding.

### Earlier controlled backend stability verification

The following results were captured against one already-running local backend and its existing Supabase database. No database reset or second simulator was used. Previous failure evidence showed pool pressure during concurrent WebSocket handshakes (10 total, 0 idle, up to 10 waiting) and transaction-acquisition `P2028` errors around the configured acquisition window. Long simulator transactions also spent about 5.35 seconds in the callback and about 5.74 seconds through failure/commit handling. This supports transaction/pool contention as a contributor; it does not establish a Supabase free-tier limit as the cause.

After the optimizations, the load script completed **375/375 HTTP 2xx requests**: sequential 5 per endpoint, concurrency 5 with 10 per endpoint, concurrency 10 with 20 per endpoint, and concurrency 20 with 40 per endpoint. There were no HTTP 500s or transport failures. At concurrency 20 (40 requests per endpoint), measured average / p50 / p95 / p99 / maximum latency in milliseconds was:

| Endpoint | Requests | Avg | p50 | p95 | p99 | Max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Health | 40 | 12.83 | 11.83 | 23.47 | 24.96 | 24.96 |
| Match list | 40 | 360.84 | 418.72 | 602.20 | 628.96 | 628.96 |
| Match detail | 40 | 413.35 | 456.24 | 652.67 | 687.13 | 687.13 |
| Scorecard | 40 | 378.72 | 411.85 | 599.74 | 621.03 | 621.03 |
| Ball history | 40 | 438.78 | 441.30 | 677.15 | 685.78 | 685.78 |

The hackathon brief sets no REST latency threshold. This is a local sample, not a guarantee. Before optimization, a 35-request mixed run had 9 HTTP 500s (average 1,801 ms, p95 3,425 ms, max 5,657 ms); later diagnostics observed P2028 during concurrent work.

The simulator includes transaction work in its 2,000 ms delivery schedule and caches team rosters within a cycle. Match list, detail, scorecard and ball-history reads each use a single PostgreSQL statement. The WebSocket hub shares in-process match-head reads and keeps a bounded recent-event replay buffer with database fallback for older cursors. Only one simulator tick runs at a time. The current [Phase 5.3.1 scoring path](#phase-531-timing-checks-on-windows) verifies the saved match state and sequence inside the transaction and broadcasts after commit.

In the earlier 20-delivery WebSocket check, all 50 local clients synchronized and received every delivery. The run recorded 1,000 receipts with **zero missing, duplicate or out-of-order events** and 50 cleanup records. Generation-to-receipt was average **882.44 ms**, p95 **1,233.77 ms**, max **1,275.73 ms**. At least 51 receipts exceeded one second (the exact count was not captured). Commit-to-receipt was average **2.95 ms**, p95 **5.63 ms**, max **9.59 ms**. Both P95 and maximum latency exceeded one second in that sample. The check used same-host monotonic timestamps. One pre-existing UI connection was also subscribed. This captured run predates the measurement script’s p99 and over-one-second count output, so generation/commit p99 and the exact over-one-second count were not recorded. Public-network timing remains unverified.

A separate five-client replay check replayed 25 earlier balls, then delivered three new live balls per client in order with no gaps or duplicates. Its live generation-to-receipt maximum was **1,025.24 ms**. That earlier verification window contained 193 persisted-delivery gaps with an average of **1,373.52 ms**, p95 **1,732.27 ms**, maximum **5,601.35 ms**, with **1/193** over three seconds. It included one first-to-second innings transition at **1,198.07 ms**, but no completed-match/cycle transition. At the 5,601 ms gap, diagnostics recorded a `P2028` transaction timeout after 2,006 ms, followed by `ENETUNREACH`. The next successful transaction spent 1,475 ms acquiring/executing before commit. The pool showed no waiting requests. No HTTP 5xx occurred in the 375-request REST load run. The backend continued serving REST, but its persisted sequence stopped at **10,690**. After reloading the existing watched child, the sequence advanced from 10,690; REST returned contiguous history **10,691–10,727**, and a WebSocket replay later delivered **10,691–10,765** followed by live **10,766**. This verifies persisted-state recovery and replay continuity after reload. The focused retry test separately covers automatic in-process recovery from injected transient failures. The exact underlying network cause is not established.

A separate historical run measured a **2,706.59 ms** cycle-transition gap, including a 500 ms pause and 979 ms initialization. The Phase 5.3.1 benchmark used the current 10,000 ms pause.

The Phase 3.6 cadence check used one already-running local backend and a single WebSocket observer, receiving 24 newly committed deliveries (sequences **14,197–14,220**) in cycle 60. Server-side monotonic commit-gap diagnostics for the 23 intervals measured average **2,512.02 ms**, p95 **3,161.13 ms**, maximum **3,600.58 ms**, with **2/23** over three seconds. It crossed one innings boundary at **2,681.13 ms** and did not include a cycle boundary. No Prisma errors or HTTP 5xx were logged in that sample window. A wider immediately subsequent diagnostic window (sequences **14,198–14,263**, 66 intervals) measured average **2,583.51 ms**, p95 **3,349.44 ms**, maximum **6,014.80 ms**, with **9/66** over three seconds. The largest gaps coincided with successful simulator transactions lasting **4,247.50 ms** and **6,013.49 ms**; no transaction error was recorded for those deliveries. This establishes a real cadence miss under observed database latency variation. Lowering the timer target alone would increase database load and still cannot bound a transaction that takes several seconds, so those historical measurements retain the former 2,500 ms target; Phase 3.7 changes the default to 2,000 ms and fresh measurements are recorded below. The sample covered one innings transition and no completed-match/cycle transition.

During a later browser tab check, the existing backend logged transient `P2028` failures and bounded retries after sequence **14,441**. It recovered and the persisted head subsequently advanced to **14,448**; the gap across that retry episode was about **149 seconds**. This recovery gap is separate from normal-operation cadence statistics and shows that simulator continuity through a transient database failure is still not a three-second guarantee.

A prior local read check during database instability found `/api/health` returning 200 while match-detail and chat-history exceeded a five-second client timeout, so authenticated chat was not verified at that earlier checkpoint. Phase 3.7 subsequently passed the isolated live-database chat verification described below.

### Phase 3.7 verification

`npm run verify:chat-db` passed against the configured Supabase database and existing `demo` match. It verified email format and normalization, Argon2id hashing, case-insensitive duplicate signup returning `409`, uppercase login, fan/admin authorization, empty-message rejection, the sixth-message `429`, pending-message privacy, admin-only queue access, approval/rejection, and that only approval publishes. It removed the two temporary users and five messages; no match, ball, prediction, or simulator data was changed. Automated WebSocket tests verify that pending/rejected chat frames are not sent and approved frames remain match-scoped.

The Gemini model catalog was queried with the configured server key. It listed `gemini-helium`, `gemini-4-helium`, and `gemini-3.8-flash` as text-generation IDs. Minimal `generateContent` checks returned HTTP `200` for both Helium IDs (3,349 ms and 5,042 ms); both reported served model version `gemini-helium`. `gemini-3.8-flash` timed out after 15,008 ms. The moderation call uses `gemini-helium`, a low thinking level, a 128-token response budget, and an 8-second client timeout (the provider request deadline remains 10 seconds). This gives the classification response enough output budget while keeping the AI call outside database transactions. The end-to-end moderation check passed: a safe message was approved, persisted, and broadcast; an abusive message received HTTP `422` with no persistence or broadcast. Provider availability and quota can vary.

The cadence target reported by the running simulator was **2,000 ms**. Server monotonic diagnostics for successful persisted sequences **15,228–15,265** in cycle 64, innings 2 measured **38 gaps**: average **2,208.71 ms**, p95 **3,164.26 ms**, maximum **7,608.09 ms**, with **2/38** over three seconds. Sequence 15,228 had a 3,164.26 ms gap; sequence 15,254 had a 7,608.09 ms gap alongside a successful **7,207.50 ms** simulator tick. These were active-play intervals; no innings or cycle transition occurred. The separate one-client `verify:delivery-cadence` run received 24 consecutive new events (15,228–15,251) and measured 23 post-first-event receipt intervals averaging **2,012.14 ms**, p95 **2,740.33 ms**, maximum **2,904.66 ms**, with none over three seconds. That client-only interval omits the first persisted gap before sequence 15,228, so the server diagnostic is the more complete cadence result. The local sample therefore still records cadence misses; the 2,000 ms target does not guarantee a three-second maximum when database operations stall. No multi-client latency or concurrent REST load test was run in this phase, and public-network latency remains unverified.

Repeat the controlled checks from the repository root (the backend must already be running once; diagnostics must be enabled for WebSocket stage timing):

```bash
(cd server && npm run verify:rest-load)
(cd server && WS_LOAD_CLIENTS=50 WS_LOAD_EVENTS=3 npm run verify:websocket-load)
(cd server && WS_LOAD_CLIENTS=5 WS_LOAD_EVENTS=3 WS_LOAD_REPLAY_BEHIND=5 npm run verify:websocket-load)
```

The REST script stops escalating after any non-2xx response or transport failure. The WebSocket script reports replay separately from live delivery latency, uses same-host `process.hrtime.bigint()` diagnostic timestamps, and checks cleanup records. Do not run another backend or simulator to execute these scripts.

From the repository root, start the backend in Terminal 1:

```bash
(cd server && npm run dev)
```

From the repository root, start the integrated client in a second terminal:

```bash
(cd client && npm run dev)
```

Open the local URL printed by Vite. `/matches` loads persisted match rows. Open `demo` for match and scorecard snapshots, recent persisted deliveries, then replay and live events. If the backend is down, the UI displays an error and does not substitute fixtures.

In Terminal 2, connect with the installed Node.js `ws` package:

```bash
(cd server && node --input-type=module -e 'import WebSocket from "ws"; const socket = new WebSocket("ws://localhost:3000/ws?matchId=demo&since=0"); socket.on("message", (data) => console.log(data.toString())); socket.on("close", () => console.log("WebSocket closed"));')
```

The first frame reports `replay: "in_progress"`, followed by ordered historical ball events and a `sync_complete` frame; later frames are live events. Open the same command in a second terminal to check fan-out.

The same match subscription also receives `chat_message` frames. These events are persisted before broadcast and do not use the ball sequence cursor. Chat messages committed while a socket is synchronizing are buffered in order; if that bounded buffer fills, the server closes the client so the frontend can recover missed messages through `afterId` pagination.

```json
{
  "type": "chat_message",
  "matchId": "demo",
  "message": {
    "id": 91,
    "matchId": "demo",
    "text": "What a delivery!",
    "createdAt": "2026-12-24T06:00:00.000Z",
    "moderationStatus": "approved",
    "user": { "id": 7, "name": "Fan" }
  }
}
```

For a manual socket reconnect check, note the last `seq` processed, close the first client, then reconnect with `since=<that seq>`. Confirm the server sends only later events in order, reaches `sync_complete`, then continues with live events. Full browser end-to-end checking remains pending.

In a browser console, the equivalent is:

```js
let lastProcessedSeq = 0
const socket = new WebSocket(`ws://localhost:3000/ws?matchId=demo&since=${lastProcessedSeq}`)
socket.onmessage = ({ data }) => {
  const message = JSON.parse(data)
  if (message.type === 'ball') {
    if (message.seq <= lastProcessedSeq) return
    if (message.seq !== lastProcessedSeq + 1) {
      console.error('Sequence gap; reconnect using', lastProcessedSeq)
      socket.close()
      return
    }
    console.log(message)
    lastProcessedSeq = message.seq
  } else {
    console.log(message)
  }
}
// Run socket.close() from the console when you want to disconnect.
```

## Security considerations

- Keep `server/.env` and database credentials private. The root `.gitignore` ignores `.env` and `.env.*` while allowing `.env.example`.
- Keep `sslmode=verify-full` and URL-encode reserved password characters in PostgreSQL URLs.
- Passwords use Argon2id; JWTs are verified on the server, and the server assigns new users the `fan` role. Admin privileges come from the seed configuration.
- Request bodies are validated with Zod. Error logging omits full error messages to reduce the chance of printing credentials.
- Chat sending is fan-authenticated and rate limited. Gemini moderation runs before message persistence: safe content is approved automatically, abusive content returns `422`, and uncertain/provider-failure cases remain pending. The model receives only the candidate message text. Admin review stays available for pending messages. Live Gemini moderation was verified with the configured key and `gemini-helium`.
- Set `BROWSER_ORIGINS` to the trusted frontend origins, including the public same-origin URL if applicable. When configured, HTTP requests, preflight and WebSocket upgrades with other origins receive HTTP 403 before any database lookup. Invalid configuration fails at startup. Only development and tests allow a blank setting. Requests without an Origin header still use the normal authentication and authorization checks.
- Authentication uses separate 60-second windows for signup (10 per IP), login (20 per IP) and login by normalized email (5 across IPs). Excess requests return 429 with `Retry-After`. These limits count attempts, including successful logins. Each map retains up to 2,000 keys. Like chat and Ask limits, they reset on restart. Verify the client IP behind the proxy.
- Keep provider keys in `server/.env`; never expose them through a `VITE_` variable or browser bundle. Gemini is used only for chat moderation. Commentary, Ask the Match and innings summaries use server-side Groq with OpenRouter free fallback, while every generated answer/highlight is restricted to server-calculated persisted facts.

## Known limitations and setup dependencies

- The backend needs a reachable PostgreSQL database, a `JWT_SECRET`, and a seeded `demo` match before it can start successfully.
- `demo-classic` is a fixture retained for component tests; only `demo` is the documented seeded demo match.
- The match summary list refreshes every 30 seconds and when the browser regains focus. A detail view uses its active socket and refreshes snapshots after sync and innings/cycle boundaries.
- When recent history retrieval fails but the socket remains available, the view keeps functioning and shows a history warning; it does not invent deliveries.
- Required run rate uses the simulator’s current 120-legal-ball limit because the match API does not expose an innings quota.
- A completed demo cycle is retained for the configured inter-match pause (default 10 seconds) before the next cycle. The backend persists the innings result and completed status. The UI refreshes from that snapshot.
- The recent delivery feed keeps up to 50 balls and adds persisted match-result and innings-transition summaries. Prior completed-cycle result metadata is bounded to the latest 20 cycles; the current-over strip is restricted to the newest cycle and innings.
- The scorecard response contains dismissal counts but no dismissal type or reliable participation/did-not-bat flag. The UI shows `Out` for recorded dismissals and only shows `Not out` for a batter with faced balls and no recorded dismissal.
- Total extras are derivable from the full scorecard aggregates, but the API has no extras breakdown or maidens. The UI does not derive fall of wickets from its bounded delivery feed.
- `GET /api/matches` provides a current-cycle scoreboard, not both innings' full final scores. Completed match cards show the persisted result and link to the detail scorecard for both innings rather than deriving a missing score.
- Prediction submission, history, settlement, leaderboard aggregation, and post-commit socket notification use the existing schema. `npm run verify:predictions-db` runs a controlled verification against the configured database using a temporary uniquely named match and users, then removes those rows. It verifies concurrent duplicate prevention, wide locking, settlement and history across innings/cycles, shared fan token use for predictions and chat, tied ranking, and realtime WebSocket publication. The frontend uses the shared signed-in session; browser end-to-end verification against the live backend remains outstanding.
- Chat moderation uses the existing `Message.moderationStatus` field and requires no schema migration. Gemini safe results are auto-approved; abusive results are rejected without persistence. Uncertain results and API-key, timeout, quota, or provider failures remain pending and private for admin review. The sliding-window limiter is in process memory, so its 5-per-10-second limit is per user per backend instance and resets on restart; this single-instance demo does not provide a shared distributed limit. AI classification can make mistakes and is not a substitute for human review or a robust production trust-and-safety system.
- The owner-reported manual checks cover live scores, scorecards, reconnect replay, innings transition, completed match result, cycle restart, outage recovery, and responsive layout. This Phase 3.8 run did not perform browser verification at the listed viewport widths; no new browser pass is claimed here.
- The prior concurrent REST failures were followed by instrumented P2028 transaction-acquisition failures. Single-statement read paths and shorter simulator transactions were implemented; the latest 375-request local run had no failures. This does not establish long-run or deployed stability.
- A previous run recorded a 5,601 ms gap with `P2028` followed by `ENETUNREACH`. Phase 5.3.1 had no failed transactions in the live-provider run, but three active intervals still exceeded three seconds.
- The WebSocket score stream remains public. Browser origins are required in production. Clients without an Origin header still need authentication on protected HTTP routes.
- Restart recovery scans unfinished stored deliveries in bounded pages and can take longer than simulator startup. Provider failures, cooldowns, timeouts, invalid output and queue overflow trigger deterministic fallback. Ask the Match supports only fact categories backed by stored data. The mixed test verifies recovery of unfinished commentary and innings summaries across a backend process restart.
- The in-process simulator requires one backend. A dedicated PostgreSQL session guards startup with an advisory lock. This consumes one connection in addition to the application pool. The socket hub and rate limits remain process-local. Stop the old service before every replacement.
- The local REST load passed. Phase 5.3.1 preserved delivery order and completeness across 50 local clients. Generation-to-receipt P95 was 580.43 ms, but four deliveries exceeded the one-second limit. Production availability remains unverified.

## Upcoming development roadmap

1. Browser-check the current layouts and lifecycle timeline at 320, 360, 390, 430, 768, 1024, 1280, and 1440px; repeat simulator transition cadence checks over a longer run.
2. Repeat mixed load and reconnect checks with the deployed database, browser clients and public network before accepting the timing targets.

## Phase 2.6 manual end-to-end checklist

1. Configure the backend’s private `server/.env`, apply migrations/seed only if required by the local database, and start one backend and one Vite client using the commands above.
2. Confirm `/matches` lists only rows returned by `GET /api/matches`. Stop the backend and confirm an error/retry state appears without fixture cards; restart it and retry.
3. Open the seeded `/matches/demo`. In browser DevTools Network, confirm the detail, scorecard, and `balls?since=` requests. Confirm the socket URL contains `matchId=demo&since=<lower snapshot cursor>` and the UI moves from connecting to synchronizing to connected.
4. Let the simulator run. Confirm each new event appears once, in order, with the scoreboard and scorecard figures moving consistently. Observe wides/no-balls retaining the legal-ball notation and the current-over strip retaining repeated ball numbers.
5. Disconnect the browser network briefly, then restore it. Confirm reconnecting is visible, missed deliveries replay without duplicates, and the stream cursor continues across innings/cycle changes.
6. During the second-innings final delivery, confirm the completed status, both final scores, and winner/margin (or `Match tied`) remain visible for the configured interval. Reconnect in that interval and confirm the completed state loads before the socket syncs.
7. After the interval, confirm the new cycle starts at first innings with its target and required rate cleared, scorecard/over strip reset, and the first new delivery continues at `lastSeq + 1`. Confirm the recent feed labels cycle and innings boundaries.
8. Navigate to another route or away from the match, then return. Confirm the previous connection is cleaned up and a new snapshot/socket pair synchronizes.
9. Compare visible match and scorecard values with the REST response and confirm no status says connected before `sync_complete`.
10. After a cycle changes, confirm the feed order is the new cycle’s first delivery, the new-cycle separator, the previous cycle’s persisted result (both final scores and overs), then the previous final delivery. Confirm that prior-cycle balls do not appear in the new current-over strip.

Automated checks cover lifecycle summaries, transaction retry recovery and API deadlines. The owner reports that match-result and automatic restart behavior passed manual tests. Phase 2.6 remains open. The Phase 5.3.1 Supabase run missed both timing limits, and verification across all requested browser widths and deployed networks remains outstanding.
