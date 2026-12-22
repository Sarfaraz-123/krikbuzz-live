# Krikbuzz Live

Krikbuzz Live is a live cricket match centre project for **India AI Open 2026, Round 2**. This repository currently contains the backend foundation, a seeded demo match, and an unconnected React starter page.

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
| Implemented | Express health, authentication, match list/detail, scorecard, and ball-history routes; a WebSocket delivery stream on the same HTTP server; server-side fan/admin roles; a persistent sequenced demo simulator; Prisma schema, initial migration, and idempotent seed. |
| Verified | Supabase was migrated and seeded, admin login and Phase 2.1 match reads were manually checked, and simulator persistence was checked. All 49 automated tests pass. In a controlled loopback test, 25 bus events had 0.09 ms median and 1.33 ms maximum publish-to-client latency; this does not measure database or production network latency. |
| Present but not connected | The client remains the Vite starter screen. `@google/genai` is declared but unused; there is no Gemini integration. |
| Not yet verified | Long-running simulator uptime, production deployment, multi-instance delivery, real-network one-second delivery, and the hackathon’s 50-client load target. |

## Implemented features

- `GET /api/health` returns exactly `{"status":"ok"}`.
- Public match read APIs return persisted match summaries, current-cycle innings and scoreboard state, batting and bowling figures calculated from persisted deliveries, and sequence-ordered ball history for a `since` cursor.
- WebSocket clients can subscribe to one match at `/ws?matchId=<id>`. Committed simulator deliveries are broadcast only to subscribers of that match.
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
| React, Vite, and Tailwind CSS | Client scaffold and build tooling. The current page is still the Vite starter and does not call the API. |
| Vitest and Supertest | Backend unit and HTTP contract tests. |
| Oxlint | Client lint command. There is no backend lint script. |
| `ws` | WebSocket delivery transport attached to the existing HTTP server. |
| `@google/genai` | Present in server dependencies but not used by current source code. |

## High-level system architecture

```mermaid
flowchart LR
  Browser["React + Vite starter page<br/>not connected to the API"]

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
  Browser -. "planned API integration" .-> API
```

The simulator publishes to `ballBus` only after its Prisma transaction resolves. The WebSocket hub subscribes to that bus and sends each event to clients connected for the event’s match. Match read requests use repeatable-read database transactions to keep returned match sequence and innings state consistent with simulator commits.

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
│       └── main.jsx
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

Both `matchId` and `since` are required. For a first connection use `since=0`; reconnect clients should pass their last applied sequence. The cursor must be a non-negative database integer no greater than the match’s current `lastSeq`. The server acknowledges the subscription:

```json
{"type":"subscribed","matchId":"demo","since":12,"headSeq":25,"replay":"deferred"}
```

Each committed live delivery is then sent as a `type: "ball"` message using the same serialized fields as the REST ball-history response:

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

At this phase, `since` is validated and echoed, but historical deliveries are not replayed. `replay: "deferred"` makes that limitation explicit; only deliveries published after subscription are streamed. Phase 2.3 will add ordered catch-up before live delivery. Text messages from clients are answered with an `unsupported_message` error and the connection is closed.

Invalid connection parameters are rejected before upgrade with HTTP `400`; an unknown match gets `404`; a database lookup failure gets `503`. A cursor ahead of `lastSeq` gets `400`. Duplicate or stale bus sequences are dropped. The server pings clients every 30 seconds, removes disconnected or failed clients, and closes slow clients whose buffered output exceeds 256 KiB. Shutdown removes the bus listener and closes WebSocket clients.

## Testing

From the repository root, run the backend tests:

```bash
(cd server && npm test)
```

From the repository root, run the client checks:

```bash
(cd client && npm run lint && npm run build)
```

The backend tests cover health, auth, match read contracts, WebSocket validation and broadcasting, simulator post-commit publication, cleanup, slow/failed subscriber isolation, and scoring. WebSocket tests use real loopback HTTP/WebSocket sockets with a mocked match lookup; the 25-message latency check measured from `publishBall()` to parsed client-message receipt. These tests do not measure database or production network latency. The current test run passed 49 tests across 6 files.

From the repository root, start the backend in Terminal 1:

```bash
(cd server && npm run dev)
```

In Terminal 2, connect with the installed Node.js `ws` package:

```bash
cd server
node --input-type=module -e 'import WebSocket from "ws"; const socket = new WebSocket("ws://localhost:3000/ws?matchId=demo&since=0"); socket.on("message", (data) => console.log(data.toString())); socket.on("close", () => console.log("WebSocket closed"));'
```

The first frame reports `replay: "deferred"`; later frames are live ball events. Open the same command in a second terminal to check fan-out. To test another match, replace `demo` with an existing match ID.

In a browser console, the equivalent is:

```js
const socket = new WebSocket('ws://localhost:3000/ws?matchId=demo&since=0')
socket.onmessage = ({ data }) => console.log(JSON.parse(data))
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
- The React page is still the Vite starter screen and is not connected to the backend.
- The schema includes prediction and message models, but their APIs and business logic are not implemented.
- WebSocket delivery is live-only in this phase. The cursor is acknowledged but historical replay and race-free reconnect catch-up are not implemented yet.
- The WebSocket route is public and does not authenticate clients or restrict `Origin`; add deployment policy before exposing it beyond the demo.
- `@google/genai` is present in server dependencies but unused in source. There is no Gemini commentary, Q&A, or moderation implementation.
- The simulator is in-process. There is no distributed leader election or multi-instance coordination; run one backend instance for the demo.
- The short local simulator check does not establish long-run timing, production availability, or 50-client fan-out performance.

## Upcoming development roadmap

1. Implement ordered reconnect replay before switching a reconnected client to live WebSocket delivery.
2. Replace the starter page with the mobile-first match UI and connect it to match, scorecard, ball-history, and live delivery APIs.
3. Implement predictions, settlement, and leaderboard behavior.
4. Add match chat, rate limiting, and moderation.
5. Integrate grounded AI commentary and Ask the Match using stored match data; keep AI work off the scoring path.
6. Add database integration tests, accessibility checks, long-running simulator checks, and multi-client realtime/load verification.
