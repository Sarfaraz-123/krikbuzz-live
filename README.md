# Krikbuzz Live

Krikbuzz Live is a cricket match centre project for **India AI Open 2026, Round 2**. The repository contains a Node.js backend and a fixture-backed React match-centre preview. The frontend is not connected to the backend yet; that work is Phase 2.5.

## Project overview and objective

The project objective is to give fans one place to follow a cricket match as it happens: a current score, ball-by-ball updates, predictions, fan chat, and answers grounded in stored match data. The intended demo match ID is `demo`.

The current implementation is an early foundation for that product, not a complete live match centre. Implemented behavior and planned work are listed separately below.

## Contents

[Overview](#project-overview-and-objective) · [Problem statement](#problem-statement-summary) · [Status](#current-development-status) · [Implemented features](#implemented-features) · [Technology](#technology-stack) · [Architecture](#high-level-system-architecture) · [Structure](#project-structure) · [Prerequisites](#prerequisites) · [Environment](#environment-variables) · [Installation](#local-installation) · [Database](#database-setup-migrations-and-seeding) · [Run](#run-the-apps) · [API](#api-endpoints) · [Testing](#testing) · [Security](#security-considerations) · [Limitations](#known-limitations-and-setup-dependencies) · [Roadmap](#upcoming-development-roadmap)

## Problem statement summary

The hackathon brief asks for a mobile-first cricket experience that fans can keep open through a match. It calls for every delivery to reach connected fans within one second, ordered recovery of missed deliveries after reconnecting, next-over predictions and a live leaderboard, rate-limited moderated chat, and grounded AI commentary and match Q&A that do not block scoring. The simulator must keep the `demo` match live with at least one delivery every three seconds.

## Current development status

| Status | What is present |
| --- | --- |
| Implemented | Backend health, auth, match reads and scorecards; same-server WebSocket broadcasting and ordered replay; simulator; responsive match listing and details pages, scoreboard, scorecard, deterministic delivery feed, fixture data, and reusable sequence-aware WebSocket client utility. |
| Verified | Earlier user-reported checks cover Supabase initialization and Phase 2.1 match reads. Phase 2.3 end-to-end replay against Supabase is pending. Current backend and frontend automated suites pass; frontend lint and production build pass. The local latency check is a controlled loopback test, not a database or production network measurement. |
| Fixture-only | The React pages use contract-shaped examples, including one completed example. They do not fetch backend data or open a live socket. The reusable WebSocket utility is tested with controlled transports. |
| Not yet verified | Full manual end-to-end frontend/backend behavior, long-running simulator uptime, production deployment, multi-instance delivery, real-network one-second delivery, and the hackathon’s 50-client load target. |

## Implemented features

- `GET /api/health` returns exactly `{"status":"ok"}`.
- Public match read APIs return persisted match summaries, current-cycle innings and scoreboard state, batting and bowling figures calculated from persisted deliveries, and sequence-ordered ball history for a `since` cursor.
- WebSocket clients subscribe with `/ws?matchId=<id>&since=<seq>`. The server replays persisted deliveries after that cursor, then sends live deliveries to that match’s subscribers.
- The React preview has `/matches` and `/matches/:id` routes, responsive match cards, scoreboard and chase metrics, both-innings scorecards, and a deterministic recent-delivery feed. All displayed match data is fixture data.
- The reusable browser WebSocket client validates acknowledgements and ball sequences, applies bounded jittered reconnects, and keeps a match-wide cursor. The preview does not instantiate it.
- Signup creates fan accounts with Argon2id password hashes. Login issues JWT bearer tokens. Signup input cannot assign an admin role.
- The seed creates or updates an admin account, India and Australia, 22 players, and the `demo` match with its initial innings state.
- The server connects to PostgreSQL through Prisma and starts the in-process `demo` simulator during startup. Each simulator tick stores a ball and updates the innings and match state in a transaction. Delivery sequence numbers increase from the match’s stored `lastSeq`.
- The simulator targets a two-second interval and begins its first tick immediately. A short local run showed five consecutive persisted balls with gaps of about 2.0–2.1 seconds; this is not a long-duration or load test.
- Error logging records the error type and code without printing the full error message, which could contain connection details.

## Technology stack

| Technology | Purpose and current use |
| --- | --- |
| Node.js (ES modules) | Runs the backend and project scripts. Node.js 22 LTS is used for local setup. |
| Express | Provides health, auth, match-read, and admin simulator HTTP routes. |
| Prisma 7 and `@prisma/adapter-pg` | Defines the PostgreSQL schema, runs migrations, and connects backend queries through the `pg` driver adapter. |
| Supabase PostgreSQL | Hosted PostgreSQL database only. App authentication remains JWT-based; Supabase Auth and Supabase Realtime are not used. |
| `argon2`, `jsonwebtoken`, and Zod | Hash passwords, sign and verify bearer tokens, and validate auth request bodies. |
| React, Vite, React Router, and Tailwind CSS | Responsive match listing/details pages and local client build. The UI currently renders fixtures and does not call the API. |
| Lucide React | Consistent interface icons. |
| Supertest | Backend HTTP contract tests. |
| Vitest | Frontend component/utility and backend tests. The client test command reuses the Vitest installation in `server/` to avoid a second copy. |
| Oxlint | Client lint command. There is no backend lint script. |
| `ws` | WebSocket delivery transport attached to the existing HTTP server. |
| `@google/genai` | Present in server dependencies but not used by current source code. |

## High-level system architecture

```mermaid
flowchart LR
  Browser["React + Vite match-centre preview<br/>fixture data only"]
  Fixtures["Contract-shaped client fixtures"]
  ClientSocket["Reusable browser WebSocket utility<br/>not instantiated by UI"]

  subgraph Backend["Node.js backend"]
    HTTP["Existing Node HTTP server<br/>one port"]
    API["Express HTTP API<br/>health, auth, match reads, admin simulate"]
    Auth["JWT checks<br/>Argon2id password hashes"]
    Simulator["In-process demo simulator"]
    Bus["In-memory ball listener bus"]
    Hub["Match-scoped WebSocket hub<br/>/ws"]
    Prisma["Prisma 7<br/>PostgreSQL adapter"]
    Clients["Subscribed WebSocket clients<br/>UI integration pending"]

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
  Fixtures --> Browser
  ClientSocket -. "Phase 2.5 integration" .-> Hub
  Browser -. "Phase 2.5 integration" .-> API
```

The simulator publishes to `ballBus` only after its Prisma transaction resolves. The WebSocket hub registers a client for buffering before it reads a repeatable-read `lastSeq` high-water mark, then pages through persisted balls up to that mark. Live events received during replay are buffered, deduplicated against history, drained in sequence order, and followed by `sync_complete`. Match read requests also use repeatable-read transactions.

### Frontend preview and integration boundary

The client has two routes: `/matches` lists the fixture examples, and `/matches/:id` shows a match detail page. `MatchCard`, `Scoreboard`, `Scorecard`, `DeliveryFeed`, and reusable status panels are presentation components. `src/data/fixtures.js` mirrors the match, scorecard, and ball-event response shapes; the completed `demo-classic` example is fixture-only and is not a seeded database match.

`src/lib/matchConnection.js` is an independent browser WebSocket utility. The UI does not instantiate it or call any backend API in this phase. The delivery feed renders at most the newest 50 entries. Required run rate uses legal balls and the current simulator’s 120-ball innings limit; that limit is not a field in the match API response. The scorecard API reports dismissal counts but no dismissal types or definitive did-not-bat flag, so the UI does not invent either.

Phase 2.5 should fetch match detail and scorecard snapshots, keep their `lastSeq` values separately, and connect from the lower sequence so replay covers the older snapshot. For each incoming ball, only apply it to a view whose applied sequence is lower; skip state updates for sequences already included in that view’s snapshot while still advancing the connection’s contiguous cursor. Refresh the scorecard after synchronization and on innings/cycle changes. Discard any REST response whose `lastSeq` is older than that view’s applied sequence. Keep the match-wide WebSocket cursor through innings and cycle transitions.

## Project structure

```text
.
├── .env.example
├── .gitignore
├── README.md
├── client/
│   ├── .gitignore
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
│       │   ├── MatchCard.jsx
│       │   ├── Scoreboard.jsx
│       │   ├── ScorecardTables.jsx
│       │   ├── StatusIndicator.jsx
│       │   └── matchCentre.test.jsx
│       ├── data/
│       │   └── fixtures.js
│       ├── lib/
│       │   ├── cricket.js
│       │   ├── cricket.test.js
│       │   ├── matchConnection.js
│       │   └── matchConnection.test.js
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

Each app has its own `package.json` and lockfile. The root `.env.example` is the only checked-in environment template; `server/.env` is local.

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
| `ADMIN_EMAIL` | For seeding | Email for the seeded admin account. |
| `ADMIN_PASSWORD` | For seeding | Password for the seeded admin account. It is stored as an Argon2id hash. |
| `GEMINI_API_KEY` | No | Reserved for a proposed Gemini integration; current source does not read it. |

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
cd server
npx prisma validate --config prisma7.config.ts
npm run db:generate
npm run db:migrate
npm run seed
```

The migration creates the current schema. The seed is repeatable and upserts the admin, teams, and players; it preserves an existing demo match state and refuses to initialize a match that has deliveries but no simulator state. The public match ID is `demo`.

From `server/`, `npm run db:deploy` applies committed migrations without creating a development migration.

## Run the apps

After seeding, start the backend and client in separate terminals. Run each command from the repository root:

```bash
cd server
npm run dev
```

```bash
cd client
npm run dev
```

The backend uses port `3000` unless `PORT` is set. Vite prints its local development URL in the client terminal.

## API endpoints

The backend defaults to port `3000`. These are the HTTP routes currently registered:

| Method and path | Purpose | Access |
| --- | --- | --- |
| `GET /api/health` | Health check. Exact response: `{"status":"ok"}`. | Public |
| `POST /api/auth/signup` | Fields: `email`, `password`, and `name`. Creates a fan account and returns a token plus `id`, `name`, and `role`; does not return the password hash. | Public |
| `POST /api/auth/login` | Fields: `email` and `password`. Returns a JWT plus `id`, `name`, and `role` on success. | Public |
| `GET /api/matches` | Returns `{ "matches": [...] }` with persisted match/team summaries, the current-cycle scoreboard when an innings exists, and each match’s `lastSeq`. | Public |
| `GET /api/matches/:id` | Returns match metadata, teams, current-cycle innings, the current scoreboard, and `lastSeq`. Returns `404` if the match does not exist. | Public |
| `GET /api/matches/:id/scorecard` | Returns match status, current cycle, `lastSeq`, innings and batting/bowling figures aggregated from persisted deliveries. Returns `404` if the match does not exist. | Public |
| `GET /api/matches/:id/balls?since=<seq>` | Returns `{ "balls": [...] }` in ascending sequence order, strictly after the non-negative integer `since`. `since` defaults to `0`; an existing match with no later deliveries returns an empty array. Returns `400` for an invalid cursor and `404` for an unknown match. | Public |
| `POST /api/matches/:id/simulate` | Starts the in-process simulator and returns `202` with `status` and `matchId`; returns `409` if that match’s simulator is already running. | Bearer token with admin role |

The server automatically starts the seeded `demo` simulator on startup, so a request to start `demo` again in that same process returns `409`. Prediction, leaderboard, chat, and Ask the Match endpoints are not implemented.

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

The subscription boundary closes the setup race: events committed before the high-water snapshot are in history; events committed after it are buffered because the socket is already registered. Duplicate overlap is removed by sequence. The hub does not skip gaps: a missing historical or live sequence produces a `sequence_gap` error and closes that connection with code `1011`, allowing the client to retry from its last processed cursor. Client text messages receive an `unsupported_message` error and close with code `1008`.

Invalid connection parameters are rejected before upgrade with HTTP `400`; an unknown match gets `404`; a database lookup failure gets `503`. A cursor ahead of `lastSeq` gets `400`. Replay database failures return a generic `replay_failed` frame and close with code `1011`. The per-client live-during-replay buffer is bounded to 256 KiB or 1,000 events; overflow closes with code `1013` so the client can retry from its last processed cursor. Replay queries use bounded 100-row pages and are not silently truncated. The server pings clients every 30 seconds, removes disconnected or failed clients, and closes clients whose outgoing buffer exceeds 256 KiB. Shutdown removes the bus listener and closes WebSocket clients.

### Browser WebSocket client utility

`src/lib/matchConnection.js` implements the tested connection utility. It is not started by the fixture UI. The utility:

- accepts a match ID, starting cursor, configurable WebSocket URL/factory, injectable WebSocket constructor and timers, and `onBall`, state, message, and error callbacks;
- enters `connecting`, `synchronizing`, `connected`, `reconnecting`, and `disconnected` states from protocol frames;
- serializes ball processing and advances its match-wide cursor only after `onBall` resolves successfully;
- drops duplicate/stale events, detects gaps, and reconnects from the unchanged cursor; innings and cycle transitions do not reset the cursor;
- verifies `sync_complete.lastSeq` equals its processed cursor and never advances the cursor based on that acknowledgement alone;
- uses full-jitter exponential backoff, starting at 500 ms and capped at 30 seconds, with eight retries before entering `disconnected`;
- stops retrying on permanent `invalid_cursor`, `match_not_found`, and `unsupported_message` server errors;
- clears timers and removes event handlers on `stop()`. A component can create it in an effect and call `stop()` in cleanup, including React StrictMode setup/cleanup cycles.

The server rejects a future cursor before WebSocket upgrade with HTTP `400`, which a browser WebSocket does not expose as an error frame. That transport failure is retried up to the utility limit, then enters `disconnected`; the caller can reset with `resetCursor(0)` and explicitly call `start()`.

This utility is independently tested with a controlled transport. The match-centre UI remains fixture-only until Phase 2.5.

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

The frontend suite contains **30 tests across 3 files** for components, cricket display calculations, fixture contracts, and connection replay/retry behavior. Component tests render semantic HTML; WebSocket tests use an injected transport and timer. These are not backend or Supabase integration tests. The backend suite passed **62 tests across 6 files** in the current run; coverage includes health, auth, match read contracts, replay and live WebSocket behavior, simulator post-commit publication, cleanup, slow/failed subscriber isolation, and scoring. Backend tests use real loopback HTTP/WebSocket sockets with mocked Prisma data.

A controlled 25-message loopback test measured backend `publishBall()` to parsed client-message receipt at median **0.05 ms** and maximum **0.12 ms** in the current run. It does not measure database replay time, external network latency, or production performance. The client production build and Oxlint checks pass; the UI has not been manually checked against the backend.

From the repository root, start the backend in Terminal 1:

```bash
(cd server && npm run dev)
```

From the repository root, start the fixture-only client in a second terminal:

```bash
(cd client && npm run dev)
```

Open the local URL printed by Vite. `/matches` shows the fixture listing; open a card for its scoreboard, scorecard, and recent-delivery feed. No backend connection is made.

In Terminal 2, connect with the installed Node.js `ws` package:

```bash
cd server
node --input-type=module -e 'import WebSocket from "ws"; const socket = new WebSocket("ws://localhost:3000/ws?matchId=demo&since=0"); socket.on("message", (data) => console.log(data.toString())); socket.on("close", () => console.log("WebSocket closed"));'
```

The first frame reports `replay: "in_progress"`, followed by ordered historical ball events and a `sync_complete` frame; later frames are live events. Open the same command in a second terminal to check fan-out.

For a manual reconnect check, note the last `seq` you processed, stop the first client, then edit its URL to use `since=<that seq>` and start it again. Confirm it receives strictly higher sequences in order, reaches `sync_complete`, then continues with live events. No end-to-end manual verification has been claimed for this phase yet.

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
// Close when done:
socket.close()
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
- The frontend is fixture-only. It does not call match, scorecard, or ball-history APIs and does not open the WebSocket connection.
- The `demo-classic` completed example is not seeded backend data; only `demo` is the public seeded demo match.
- Required run rate uses the simulator’s current 120-legal-ball limit because the match API does not expose an innings quota.
- The current scorecard response contains dismissal counts but no dismissal type or definitive did-not-bat field.
- The schema includes prediction and message models, but their APIs and business logic are not implemented.
- Replay and race-free catch-up are covered by automated tests with mocked Prisma data. Manual end-to-end verification against a running backend and Supabase database is still pending.
- The WebSocket route is public and does not authenticate clients or restrict `Origin`; add deployment policy before exposing it beyond the demo.
- `@google/genai` is present in server dependencies but unused in source. There is no Gemini commentary, Q&A, or moderation implementation.
- The simulator is in-process. There is no distributed leader election or multi-instance coordination; run one backend instance for the demo.
- The short local simulator check does not establish long-run timing, production availability, or 50-client fan-out performance.

## Upcoming development roadmap

1. Integrate the fixture-backed match centre with match detail, scorecard, and ball APIs plus the sequence-aware WebSocket utility; protect newer state from stale REST responses and preserve the cursor across cycle changes.
2. Implement predictions, settlement, and leaderboard behavior.
3. Add match chat, rate limiting, and moderation.
4. Integrate grounded AI commentary and Ask the Match using stored match data; keep AI work off the scoring path.
5. Add database integration tests, accessibility checks, long-running simulator checks, and multi-client realtime/load verification.
