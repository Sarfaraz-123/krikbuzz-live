# Krikbuzz Live

Krikbuzz Live is a cricket match centre project for **India AI Open 2026, Round 2**. It combines a Node.js and Express API, persisted PostgreSQL match state, a sequence-aware WebSocket delivery stream, and a responsive React match centre.

## Project overview and objective

The project objective is to give fans one place to follow a cricket match as it happens: a current score, ball-by-ball updates, predictions, fan chat, and answers grounded in stored match data. The intended demo match ID is `demo`.

The current implementation covers match listing, live score synchronization, scorecards, recent delivery history, and reconnect recovery. Predictions, chat, moderation, AI features, deployment, and production load verification remain planned.

## Contents

[Overview](#project-overview-and-objective) · [Problem statement](#problem-statement-summary) · [Status](#current-development-status) · [Implemented features](#implemented-features) · [Technology](#technology-stack) · [Architecture](#high-level-system-architecture) · [Structure](#project-structure) · [Prerequisites](#prerequisites) · [Environment](#environment-variables) · [Installation](#local-installation) · [Database](#database-setup-migrations-and-seeding) · [Run](#run-the-apps) · [API](#api-endpoints) · [Testing](#testing) · [Security](#security-considerations) · [Limitations](#known-limitations-and-setup-dependencies) · [Roadmap](#upcoming-development-roadmap)

## Problem statement summary

The hackathon brief asks for a mobile-first cricket experience that fans can keep open through a match. It calls for every delivery to reach connected fans within one second, ordered recovery of missed deliveries after reconnecting, next-over predictions and a live leaderboard, rate-limited moderated chat, and grounded AI commentary and match Q&A that do not block scoring. The simulator must keep the `demo` match live with at least one delivery every three seconds.

## Current development status

| Status | What is present |
| --- | --- |
| Implemented | Backend health, auth, match reads and scorecards; same-server WebSocket broadcasting and ordered replay; persisted match results and automatic cycle transition; API-backed match listing and detail; sequence-aware score, scorecard, and delivery-feed synchronization; reconnect recovery; responsive Midnight Teal UI with compact traditional scorecard tables and innings/cycle summaries. |
| Automated checks | Frontend: 66 tests across 5 files. Backend: 71 tests across 6 files (previously run). Client lint and production build pass. Frontend network tests use controlled transports; backend Prisma data is mocked. These checks do not verify a full browser-to-Supabase session. |
| Phase 2.6 status | UI redesign code and automated checks are in place, but this phase remains open until browser verification at the requested viewports and backend stability/load verification are completed. |
| Fixtures | Contract-shaped examples remain under `client/src/data/fixtures.js` for tests. The normal app does not fall back to fixtures when the backend is unavailable. |
| Manual checks reported by the project owner | Before this UI pass, live score/scorecard updates, innings transition, chase metrics, match result, automatic cycle restart, WebSocket reconnect, missed-delivery replay, outage recovery, and mobile responsiveness were reported working locally. |
| Not yet verified | The current redesign has not been visually verified across the requested viewports against a successful live match-detail load. Earlier headless Chrome captures showed intermittent generic HTTP 500 responses for detail and match-list requests. Long-running simulator uptime, production deployment, multi-instance delivery, real-network one-second delivery, and the hackathon’s 50-client load target have not been verified. |

## Implemented features

- `GET /api/health` returns exactly `{"status":"ok"}`.
- Public match read APIs return persisted match summaries, current-cycle innings and scoreboard state, batting and bowling figures calculated from persisted deliveries, and sequence-ordered ball history for a `since` cursor.
- WebSocket clients subscribe with `/ws?matchId=<id>&since=<seq>`. The server replays persisted deliveries after that cursor, then sends live deliveries to that match’s subscribers.
- The React app loads match cards, details, and scorecards from the backend. It opens the match-specific WebSocket after snapshots load and merges replayed/live events by sequence.
- Detail and scorecard snapshots keep independent `lastSeq` watermarks. The client connects from the lower watermark, applies only later events to each view, refreshes authoritative snapshots at synchronization and innings/cycle transitions, and discards stale REST responses.
- Recent ball history seeds a deduplicated 50-event feed. The stream keeps the match-wide cursor through innings and simulator-cycle transitions and recovers gaps through persisted replay.
- Signup creates fan accounts with Argon2id password hashes. Login issues JWT bearer tokens. Signup input cannot assign an admin role.
- The seed creates or updates an admin account, India and Australia, 22 players, and the `demo` match with its initial innings state.
- The server connects to PostgreSQL through Prisma and starts the in-process `demo` simulator during startup. Each simulator tick stores a ball and updates the innings and match state in a transaction. Delivery sequence numbers increase from the match’s stored `lastSeq`.
- The simulator targets a two-second interval and begins its first tick immediately. A short local run showed five consecutive persisted balls with gaps of about 2.0–2.1 seconds; this is not a long-duration or load test.
- When the second innings ends, its transaction stores the result and marks the match completed without advancing the cycle. The match stays completed for `MATCH_INTERVAL_MS` (default 2000 ms, configurable from 1000 to 3000), then the next cycle starts. The result is derived from persisted target, runs, wickets, and team IDs; tied scores are labelled `Match tied`.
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
| Native Fetch API | Cancellable JSON requests for health, matches, scorecards, and ball history. |
| Lucide React | Consistent interface icons. |
| Supertest | Backend HTTP contract tests. |
| Vitest | Frontend component/utility and backend tests. The client test command reuses the Vitest installation in `server/` to avoid a second copy. |
| Oxlint | Client lint command. There is no backend lint script. |
| `ws` | WebSocket delivery transport attached to the existing HTTP server. |
| `@google/genai` | Present in server dependencies but not used by current source code. |

## High-level system architecture

```mermaid
flowchart LR
  Browser["React + Vite match centre<br/>matches, scorecard, delivery feed"]
  ApiClient["Fetch API service<br/>REST snapshots + recent balls"]
  Sync["MatchSyncSession<br/>per-view sequence watermarks"]
  ClientSocket["MatchConnection<br/>ordered replay + reconnect"]
  Fixtures["Contract fixtures<br/>automated tests only"]

  subgraph Backend["Node.js backend"]
    HTTP["Existing Node HTTP server<br/>one port"]
    API["Express HTTP API<br/>health, auth, match reads, admin simulate"]
    Auth["JWT checks<br/>Argon2id password hashes"]
    Simulator["In-process demo simulator"]
    Bus["In-memory ball listener bus"]
    Hub["Match-scoped WebSocket hub<br/>/ws"]
    Prisma["Prisma 7<br/>PostgreSQL adapter"]
    Clients["Subscribed browser clients"]

    HTTP --> API
    HTTP --> Hub
    API --> Auth
    API --> Prisma
    Simulator --> Prisma
    Simulator --> Bus
    Bus --> Hub
    Hub --> Clients
  end

  Database[(Supabase PostgreSQL)]
  Prisma --> Database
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

The client has `/matches` and `/matches/:id`. `MatchCard`, `Scoreboard`, `Scorecard`, `DeliveryFeed`, and status panels render API-backed data. Shared tokens in `src/index.css` define the Midnight Teal palette: navbar and scoreboard `#102D32`, accent `#0D9488`, active controls `#0F766E`, page `#F1F5F4`, cards `#FFFFFF`, and scoreboard inner surfaces `#1C4146`. Cricket delivery markers and live/completed/connection statuses retain distinct semantic colours. Match detail keeps the scoreboard above mobile Live, Scorecard, and Commentary tabs; tab selection changes panel visibility while the parent synchronization session and panel state remain mounted. Below 1024px the detail panels use one column; wider layouts use a 60/40 scorecard/commentary arrangement. The Live panel shows the active over, its runs, and three recent deliveries. Commentary initially shows 15 deliveries and reveals more retained history without technical sequence counters in the heading. `src/data/fixtures.js` mirrors backend response contracts for automated tests; its completed `demo-classic` example is not a seeded database match and is never used as a runtime fallback.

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
│       │   ├── Scoreboard.jsx
│       │   ├── ScorecardTables.jsx
│       │   ├── StatusIndicator.jsx
│       │   └── matchCentre.test.jsx
│       ├── data/
│       │   └── fixtures.js
│       ├── lib/
│       │   ├── api.js
│       │   ├── api.test.js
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
    ├── prisma7.config.ts
    ├── prisma/
    │   ├── schema.prisma
    │   ├── seed.js
    │   └── migrations/
    │       ├── 20261222112424_init/migration.sql
    │       └── migration_lock.toml
    ├── src/
    │   ├── app.js
    │   ├── server.js
    │   ├── db/client.js
    │   ├── errors.js
    │   ├── logging.js
    │   ├── middleware/auth.js
    │   ├── routes/auth.js
    │   ├── routes/matches.js
    │   ├── services/ballEvent.js
    │   ├── services/ballBus.js
    │   ├── services/sequence.js
    │   ├── services/websocketHub.js
    │   └── simulator/
    │       ├── runner.js
    │       ├── scoring.js
    │       └── state.js
    └── tests/
        ├── app.test.js
        ├── logging.test.js
        ├── matches.test.js
        ├── simulator.test.js
        ├── scoring.test.js
        └── websocket.test.js
```

Each app has its own `package.json` and lockfile. The root `.env.example` contains server-only variable names. `client/.env.example` contains optional public API/WebSocket origins and no secrets. Local `.env` files remain untracked.

## Prerequisites

- Node.js 22 LTS and npm.
- A Supabase PostgreSQL project, or another reachable PostgreSQL database.
- Network access from the backend machine to the configured database.
- Git and a terminal.

## Environment variables

Copy the root `.env.example` to `server/.env` only if `server/.env` does not already exist. If it exists, update the required keys without overwriting other local settings. Keep all real values private.

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | Runtime PostgreSQL connection used by Prisma’s `pg` adapter. Use the Supabase shared session pooler on port 5432 for IPv4-compatible pooled connections. |
| `DIRECT_URL` | Optional (recommended for migrations) | Prisma CLI connection. Use the direct endpoint if the machine supports IPv6 or the project has Supabase’s IPv4 add-on. On IPv4-only networks, use the session-pooler URL. If unset, Prisma falls back to `DATABASE_URL`, which must then be session mode. |
| `JWT_SECRET` | Yes | Secret used to sign and verify auth tokens. Choose a long random value and keep it out of Git. |
| `PORT` | No | HTTP server port; defaults to `3000`. |
| `MATCH_INTERVAL_MS` | No | Completed-match pause before the next `demo` cycle, in milliseconds. Defaults to `2000`; accepted range is `1000`–`3000` to keep the simulator within the brief’s three-second delivery cadence. |
| `ADMIN_EMAIL` | For seeding | Email for the seeded admin account. |
| `ADMIN_PASSWORD` | For seeding | Password for the seeded admin account. It is stored as an Argon2id hash. |
| `GEMINI_API_KEY` | No | Reserved for a proposed Gemini integration; current source does not read it. |
| `VITE_API_BASE_URL` | No | Public API origin (scheme and host only) for deployments where frontend and backend use different origins. Leave blank for same-origin `/api` requests. Never put secrets here. |
| `VITE_WS_BASE_URL` | No | Optional public WebSocket origin (scheme and host only). Leave blank to derive `ws://` or `wss://` from the API/page origin. Never put secrets here. |

For local development, leave both client values blank. Vite proxies `/api` and `/ws` to `http://127.0.0.1:3000`; set `KRIKBUZZ_DEV_PROXY_TARGET` in the shell only if the backend uses another local origin. In production, serve the API and frontend on one origin or set the two client variables to public service origins. HTTPS pages use `wss://` automatically.

For a split-origin deployment, copy `client/.env.example` to `client/.env.local` and set those public origins before building the client. Vite embeds `VITE_` values in the browser bundle, so do not put tokens, database URLs, passwords, or provider keys there.

In the Supabase Dashboard, open the project’s **Connect** dialog and copy the connection strings there. Use the **Session pooler** string on port `5432` for `DATABASE_URL`. For `DIRECT_URL`, use the **Direct connection** string only when IPv6 or the IPv4 add-on is available; otherwise use the session-pooler string as well. Keep `sslmode=require` in both URLs. Percent-encode reserved characters in the database password. Do not use the transaction pooler for this persistent Node.js backend.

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

Edit `server/.env` privately with the database and admin settings from the table above. Do not paste credentials into the README, source code, or client environment.

## Database setup, migrations, and seeding

From the repository root, validate the schema, generate Prisma Client, apply the migration, and seed the database:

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
| `GET /api/matches/:id/balls?since=<seq>` | Returns `{ "balls": [...] }` in ascending sequence order, strictly after the non-negative integer `since`. `since` defaults to `0`; an existing match with no later deliveries returns an empty array. Returns `400` for an invalid cursor and `404` for an unknown match. | Public |
| `POST /api/matches/:id/simulate` | Starts the in-process simulator and returns `202` with `status` and `matchId`; returns `409` if that match’s simulator is already running. | Bearer token with admin role |

The server automatically starts the seeded `demo` simulator on startup, so a request to start `demo` again in that same process returns `409`. After the second innings completes, the API and scorecard expose the completed result for `MATCH_INTERVAL_MS` before the simulator starts the next cycle. The default pause is two seconds; the interval is capped at three seconds to honor the brief’s continuous-demo cadence. The brief says the demo must generate at least one delivery every three seconds and loop forever, without an explicit inter-match exception, so this phase does not increase the interval to ten seconds. Prediction, leaderboard, chat, and Ask the Match endpoints are not implemented.

### WebSocket delivery stream

The WebSocket upgrade uses the same HTTP server and port as the HTTP API. Connect with a WebSocket client to:

```text
ws://localhost:3000/ws?matchId=demo&since=0
ws://localhost:3000/ws?matchId=demo&since=12
```

Both `matchId` and `since` are required. For a first connection use `since=0`; a reconnect should pass the last delivery sequence the client successfully processed. The cursor must be a non-negative database integer no greater than the match’s current `lastSeq`.

The server registers the upgraded socket for buffering before it reads the replay boundary. Once the repeatable-read lookup captures `headSeq`, the server acknowledges and begins replay:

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

The serialized `over` field is one-based. The frontend displays it as `(over - 1).ball`, while leaving the ordinal “Current over” heading unchanged. `ball` is based on legal deliveries, so a wide or no-ball repeats that number.

The subscription boundary closes the setup race: events committed before the high-water snapshot are in history; events committed after it are buffered because the socket is already registered. Duplicate overlap is removed by sequence. The hub does not skip gaps: a missing historical or live sequence produces a `sequence_gap` error and closes that connection with code `1011`, allowing the client to retry from its last processed cursor. Client text messages receive an `unsupported_message` error and close with code `1008`.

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

From the repository root, run the backend tests:

```bash
(cd server && npm test)
```

From the repository root, run the client checks:

```bash
(cd client && npm run test)
(cd client && npm run lint)
(cd client && npm run build)
```

Install backend dependencies before running the client tests; the client test script reuses `server/node_modules/vitest` rather than adding a second Vitest dependency.

The frontend suite passes **66 tests across 5 files**. It covers API contracts, match UI, completed/tied result rendering, lifecycle ordering and deduplication, traditional scorecard rendering, mobile detail controls, live-over summaries, delivery updates and indicator semantics, history/live overlap and retry, malformed events, reconnect protocol behavior, and cleanup. REST and WebSocket dependencies use controlled mocks; no frontend test connects to Supabase. The backend suite passes **71 tests across 6 files** (from the prior backend run), covering health, auth, match reads, persisted prior-cycle summaries and deadlines, replay/live WebSockets, simulator publication, scoring, result calculation, completed-state retention, and automatic cycle transition. Prisma data is mocked while HTTP tests use local sockets. Frontend Oxlint and the Vite production build pass.

A controlled 25-message loopback test measured backend `publishBall()` to parsed client-message receipt at median **0.05 ms** and maximum **0.12 ms** in an earlier run. It does not measure database replay time, external network latency, or production performance. Earlier headless Chrome smoke checks captured one 320px match-list view, but requests for match details and a desktop match list intermittently returned the generic HTTP 500 page. The current redesign has not yet been visually checked at the requested viewport widths with live match data.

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
- Keep `sslmode=require` and URL-encode reserved password characters in PostgreSQL URLs.
- Passwords use Argon2id; JWTs are verified on the server, and the server assigns new users the `fan` role. Admin privileges come from the seed configuration.
- Request bodies are validated with Zod. Error logging omits full error messages to reduce the chance of printing credentials.
- Express CORS currently uses its default permissive configuration. Restrict allowed origins before exposing a production deployment.
- Do not put `GEMINI_API_KEY` or other secrets in the browser bundle. Gemini is not integrated yet.

## Known limitations and setup dependencies

- The backend needs a reachable PostgreSQL database, a `JWT_SECRET`, and a seeded `demo` match before it can start successfully.
- `demo-classic` is a fixture retained for component tests; only `demo` is the documented seeded demo match.
- The match summary list refreshes every 30 seconds and when the browser regains focus. A detail view uses its active socket and refreshes snapshots after sync and innings/cycle boundaries.
- When recent history retrieval fails but the socket remains available, the view keeps functioning and shows a history warning; it does not invent deliveries.
- Required run rate uses the simulator’s current 120-legal-ball limit because the match API does not expose an innings quota.
- A completed demo cycle is retained for the configured inter-match pause (default two seconds) before the next cycle. The backend persists the innings result and completed status; the UI refreshes from that authoritative snapshot.
- The recent delivery feed keeps up to 50 balls and adds persisted match-result and innings-transition summaries. Prior completed-cycle result metadata is bounded to the latest 20 cycles; the current-over strip is restricted to the newest cycle and innings.
- The scorecard response contains dismissal counts but no dismissal type or reliable participation/did-not-bat flag. The UI shows `Out` for recorded dismissals and only shows `Not out` for a batter with faced balls and no recorded dismissal.
- Total extras are derivable from the full scorecard aggregates, but the API has no extras breakdown or maidens. The UI does not derive fall of wickets from its bounded delivery feed.
- `GET /api/matches` provides a current-cycle scoreboard, not both innings' full final scores. Completed match cards show the persisted result and link to the detail scorecard for both innings rather than deriving a missing score.
- The schema includes prediction and message models, but their APIs and business logic are not implemented.
- The owner-reported manual checks cover live scores, scorecards, reconnect replay, innings transition, completed match result, cycle restart, outage recovery, and responsive layout. The current UI redesign still needs browser verification at the listed viewport widths; no browser pass is claimed here.
- In the prior Phase 2.6 local concurrency run, 9 of 35 REST requests returned HTTP 500 while sequential requests succeeded. The cause was not identified. The run is not a production benchmark, and the 50-client / one-second delivery target remains unverified.
- During the Phase 2.7 read-only browser/API check, health, match list, detail, and scorecard requests each returned HTTP 200 once (roughly 0.008, 2.88, 1.55, and 2.34 seconds respectively); a full-history `balls?since=0` request timed out at three seconds. Separate Chrome captures then showed HTTP 500 for a detail request and a match-list request. These intermittent failures remain unexplained; no application logic was changed to mask them.
- The WebSocket route is public and does not authenticate clients or restrict `Origin`; add deployment policy before exposing it beyond the demo.
- `@google/genai` is present in server dependencies but unused in source. There is no Gemini commentary, Q&A, or moderation implementation.
- The simulator is in-process. There is no distributed leader election or multi-instance coordination; run one backend instance for the demo.
- The short local simulator check does not establish long-run timing, production availability, or 50-client fan-out performance.

## Upcoming development roadmap

1. Browser-check the current layouts and lifecycle timeline at 320, 360, 390, 430, 768, 1024, 1280, and 1440px; investigate the unexplained REST 500s before claiming load reliability.
2. Implement predictions, settlement, and leaderboard behavior.
3. Add match chat, rate limiting, and moderation.
4. Integrate grounded AI commentary and Ask the Match using stored match data; keep AI work off the scoring path.
5. Add database integration tests, long-running simulator checks, and multi-client realtime/load verification.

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

Automated checks cover the lifecycle summaries and API deadline. The owner reports that the underlying match-result and automatic restart behavior passed manual tests; this redesign has not been independently verified across the requested browser widths or against a stable live local Supabase-backed application. Phase 2.6 remains open, and the pending 50-client load check is separate from this UI work.
