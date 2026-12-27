# Krikbuzz Live architecture

[Project and API reference](README.md) · [Operations](docs/deployment.md) · [Verification](docs/verification.md)

## System boundary

Krikbuzz Live has one authoritative score writer. PostgreSQL records an ordered history and the state required to generate the next delivery. A single Node.js process runs the simulator, Express API, WebSocket hub and background workers. React clients use REST snapshots for their initial view and WebSocket messages for changes.

```mermaid
flowchart LR
    Fan["Fan or admin browser"] -->|Static assets| Site["Vite build"]
    Fan -->|HTTPS| HTTP
    Hub -->|WSS| Fan
    subgraph Backend["One Node.js process"]
        HTTP["Express API"]
        Hub["WebSocket hub"]
        Sim["Demo simulator"]
        Bus["In-process events"]
        Jobs["Commentary and summaries"]
        Ask["Ask the Match"]
        Mod["Chat moderator"]
        Queue["Priority AI queue"]
        Sim -->|Committed ball| Bus
        Bus --> Hub
        Sim -->|After score broadcast| Jobs
        HTTP -->|Approved chat| Bus
        HTTP --> Ask
        HTTP --> Mod
        Jobs --> Queue
        Ask --> Queue
        Jobs -->|Saved updates| Bus
    end
    Sim <-->|Guarded writes| DB[("PostgreSQL")]
    HTTP <--> DB
    Hub -->|Replay reads| DB
    Ask -->|Read facts| DB
    Jobs <--> DB
    Queue -->|Primary| Groq["Groq"]
    Queue -->|Free fallback| ORouter["OpenRouter"]
    Mod -->|Primary| Gemini["Gemini"]
    Mod -->|Fallback| Groq
    Mod -->|Free fallback| ORouter
```

| Component | Responsibility and choice |
|---|---|
| [React client](client/src/) | Vite bundles React, React Router, Tailwind and custom CSS. The match session exposes a snapshot through `useSyncExternalStore` so changing mobile views preserves one connection. |
| [HTTP API](server/src/routes/) | Express and Zod handle requests and validation. Handlers inject services so tests can exercise timeouts and invalid answers without calling providers. |
| [Simulator](server/src/simulator/) | A timer schedules non-overlapping ticks. Scoring functions calculate the next state separately from the database write. |
| [Database adapter](server/src/db/client.js) | Prisma uses the `pg` adapter. Parameterized SQL combines related changes and reduces round trips on the hot path. The trade-off is reliance on PostgreSQL locking and statement semantics. |
| [Socket hub](server/src/services/websocketHub.js) | A same-server `ws` upgrade avoids another service. Replay, heartbeats, per-client buffers and match-scoped fan-out are local to the process. |
| [Background services](server/src/services/) | Bounded queues isolate AI latency. Saved source metadata and fallback reasons allow the UI to distinguish generated and data-based text. |

## Persistent model

The [Prisma schema](server/prisma/schema.prisma) is authoritative. The diagram shows key columns and all model relationships. Role labels distinguish multiple foreign keys to the same table.

```mermaid
erDiagram
    User ||--o{ Prediction : makes
    User ||--o{ Message : sends
    Team ||--o{ Player : fields
    Team ||--o{ Match : teamA
    Team ||--o{ Match : teamB
    Team ||--o{ Innings : bats
    Match ||--o{ Innings : contains
    Match ||--o{ Ball : sequences
    Match ||--o{ Message : scopes
    Innings ||--o{ Ball : records
    Innings ||--o{ Prediction : accepts
    Innings ||--o| InningsSummary : summarizes
    Player ||--o{ Ball : strikes
    Player ||--o{ Ball : nonStriker
    Player ||--o{ Ball : bowls

    User {
        int id PK
        string email UK
        string passwordHash
        UserRole role
    }
    Team {
        int id PK
        string code UK
    }
    Player {
        int id PK
        int teamId FK
        int battingOrder
        boolean isBowler
    }
    Match {
        string id PK
        int teamAId FK
        int teamBId FK
        int currentCycle
        int lastSeq
        json simulatorState
    }
    Innings {
        int id PK
        string matchId FK
        int battingTeamId FK
        int cycle
        int number
        int runs
        int wickets
        int legalBalls
        int target
    }
    Ball {
        int id PK
        string matchId FK
        int inningsId FK
        int strikerId FK
        int nonStrikerId FK
        int bowlerId FK
        int seq
        int batRuns
        int extras
        boolean isLegal
        boolean isWicket
        string commentary
        CommentarySource commentarySource
    }
    Prediction {
        int id PK
        int userId FK
        int inningsId FK
        int overNumber
        PredictionBucket bucket
        int points
        datetime settledAt
    }
    Message {
        int id PK
        string matchId FK
        int userId FK
        string text
        ModerationStatus moderationStatus
        uuid clientMessageId
        int publicationId
    }
    InningsSummary {
        int id PK
        int inningsId FK, UK
        string matchId
        int cycle
        int inningsNumber
        json highlights
        CommentarySource source
    }
```

The database enforces distinct `(matchId, seq)` deliveries, `(matchId, cycle, number)` innings and `(userId, inningsId, overNumber)` predictions. Summaries are unique by innings ID and by match, cycle and innings number. The summary's match ID is a lookup key. Its foreign key points to `Innings`. A player's name and batting position are each unique within a team.

## From delivery to screen

```mermaid
sequenceDiagram
    participant S as Simulator
    participant DB as PostgreSQL
    participant H as Socket hub
    participant C as Browser
    participant A as Commentary worker
    S->>S: Propose next event and score
    S->>DB: Lock and verify head, write ball and state
    Note over DB: Settle eligible picks in the same transaction
    alt Commit confirmed
        DB-->>S: Saved delivery
    else Acknowledgement uncertain
        S->>DB: Lock and read persisted head and attempted sequence
        DB-->>S: Authoritative outcome
        Note over S: Publish only a confirmed match or retry safely
    end
    opt Confirmed delivery
        S->>H: Publish ball with seq
        H-->>C: Score and delivery
        S--)A: Enqueue committed facts
        A->>DB: Save validated text or fallback once
        A->>H: Publish commentary_update
        H-->>C: Attach text by match and seq
    end
```

1. The [runner](server/src/simulator/runner.js) keeps an expected sequence and a cached match snapshot. It proposes `lastSeq + 1`. A cached proposal is provisional.
2. Ordinary cached deliveries use one implicit database transaction. [The delivery statement](server/src/simulator/writeDelivery.js) locks the match, checks the expected state, updates the innings and match, inserts the ball and settles eligible predictions. A failed state check stops the write. Initial reads, uncertain outcomes and innings boundaries use an explicit lock/read transaction. A fresh statement after locking sees concurrently committed picks.
3. The runner remembers an uncertain attempt. It compares the saved ball and match head before continuing. A matching committed ball is recovered without inserting it again. An unexpected head or mismatched delivery raises an error. Transient retries back off up to two seconds.
4. Only a confirmed score reaches the event bus. Leaderboard reads are serialized after commit and ball publication. Commentary and summaries run independently. A process crash after commit can interrupt publication. Reconnecting clients can replay from PostgreSQL.

### Scoring and cycles

[Scoring rules](server/src/simulator/scoring.js) add `batRuns + extras` to the innings and increment wickets on `isWicket`. Wides and no-balls receive a sequence number without advancing `legalBalls`. Ball positions derive from the previous legal count, so an illegal delivery can share its displayed position with the next event.

Six legal balls complete an over. For 14 legal deliveries the display reads `2.2`, meaning two overs and two balls. Run rate is `6 × runs / legalBalls`, rounded to two decimals or zero before the first legal ball. Odd completed runs and the over boundary each swap strike. The runner replaces a dismissed batter and rotates the bowler at over end.

An innings ends at 120 legal balls, ten wickets or a successful chase. The target is the first innings total plus one. After committing a result, the simulator immediately prepares the next innings under `demo`. The first delivery uses the previous tick's two-second deadline. Preparation time consumes part of that interval. A slow database can still cause a late delivery. The match sequence keeps increasing, and predictions and summaries remain scoped to their innings.

The [previous-result banner](client/src/components/PreviousResult.jsx) reads the preceding cycle's persisted result and expires ten seconds after completion. Both scoreboard and feed use the same timestamp. Replays, tab changes and reloads cannot restart the timer. Historical results remain available in the feed.

## Replay and browser state

The [HTTP history route](server/src/routes/matches.js) returns every `seq > since` in ascending order. REST and WebSockets use the same [ball serializer](server/src/services/ballEvent.js). REST adds nullable commentary metadata. The wire field `committedAt` uses the row's creation timestamp. Timing diagnostics separately measure when the server receives acknowledgement.

- The [browser session](client/src/lib/matchSync.js) loads match and scorecard snapshots with independent `lastSeq` values. It subscribes from the smaller one, advances each view only past its own watermark and refreshes authoritative snapshots at innings and cycle boundaries. The recent feed deduplicates by match and sequence and retains 50 balls.
- The server validates the browser origin, match and non-negative cursor, registers for events and captures a replay boundary. `subscribed` includes `headSeq`. It reads history in batches of 100, buffers concurrent balls, discards covered sequences and drains the remaining buffer in order before `sync_complete`. Slow or inconsistent clients are disconnected for recovery.
- [MatchConnection](client/src/lib/matchConnection.js) ignores old sequence numbers and reconnects on gaps. It advances the cursor only after successful application. Backoff includes jitter. Heartbeats remove unresponsive sockets.
- `leaderboard_update`, `chat_message`, `commentary_update` and `innings_summary` are independent events. Optional `commentarySince` requests bounded text replay. The UI can reload approved chat by publication cursor and rankings through REST. A replayed ball never adds points or increments scores twice in the same client state.

## Offline PWA scorecard

The production build registers the small service worker in [client/public/sw.js](client/public/sw.js) and links [client/public/manifest.webmanifest](client/public/manifest.webmanifest). Installation caches the built HTML, its hashed JavaScript and CSS, icons and manifest. Navigation requests fall back to the cached shell, while `/api/`, `/ws` and requests with an Authorization header are never cached. WebSocket traffic and live API updates therefore remain network-only.

The match session persists only successful public match and scorecard snapshots under `krikbuzz.scorecard.<matchId>` in local storage, with an update timestamp. It does not store balls, credentials, tokens, chat, predictions or moderator data in this cache. On an offline page load, a valid saved snapshot seeds the same match view and shows its last update time. Scorecard rendering does not depend on service-worker interception of API data.

The online/offline browser events pause the live socket while disconnected. Reconnection fetches fresh authoritative snapshots, then reopens the existing ordered socket replay from the last locally processed sequence. Snapshot watermarks prevent replayed deliveries from incrementing the score twice; the replay still fills the recent delivery feed. Network-dependent submissions, authentication and retry controls are disabled offline, with a clear status message.

For manual installation and recovery checks, build and serve the production bundle from `client/` using `npm.cmd run build` and `npm.cmd run preview -- --host 127.0.0.1`. Load `/matches/demo` while online, install from the browser menu, switch the browser network to Offline, refresh and check the saved scorecard and timestamp. Confirm network actions are disabled, restore connectivity and check ordered missed-delivery recovery and score consistency. Service workers require HTTPS or localhost and are registered only in production builds. See [README PWA checks](README.md#pwa-installation-and-offline-recovery).

## Identity, predictions and chat

**Identity.** [Signup](server/src/routes/auth.js) accepts only email, password and name. It normalizes email, hashes the password with Argon2id and creates a fan. Login returns a one-hour signed JWT and public user fields. [Protected handlers](server/src/middleware/auth.js) verify the bearer token, validate its subject and reload the user before checking roles. The browser shares a session using local storage and change events. A script injection could read the token, so page integrity matters.

**Predictions.** A submission takes a match row lock and validates the live cycle and innings. The open target is the first over that has no delivery yet, through over 20. The first persisted ball locks that over even if it is a wide or no-ball. The UI restricts entry to fans. The API enforces authentication and a unique user/innings/over key without a fan-only role check. Duplicates and expired windows return 409.

The [settlement query](server/src/simulator/writeDelivery.js) totals bat runs and extras, including the just-inserted ball exactly once. The buckets are `0-5`, `6-10` and `11+`. Exact picks earn ten points, adjacent picks three and distant picks zero. At innings end, picks for unplayed overs close at zero. [Rankings](server/src/services/predictions.js) aggregate points across cycles for that match. Equal totals share a rank. An updated leaderboard is published after settlement commits.

**Chat submission.** The [fan endpoint](server/src/routes/matches.js) accepts 1–500 trimmed characters. A per-user sliding window allows five submissions in ten seconds. HTTP 429 exposes `Retry-After`. The [composer](client/src/components/ChatComposer.jsx) keeps edits separate from the in-flight text. It reuses a UUID on retry. Concurrent identical requests share work and a unique database key on match, author and UUID prevents duplicate writes across restarts. The browser merges HTTP, approved `chat_message` events and recovered pages by stable message ID.

**Moderation.** A narrow multilingual filter rejects clear abuse before inference. [Classification](server/src/services/chatModeration.js) uses Gemini 3.5 Flash-Lite, then Groq GPT-OSS-120B and OpenRouter Free for technical failures. Each available provider gets at most one attempt. The 850/1,000/900 ms caps share 1,950 ms total. Eight active classifications can run per process. Cooldowns skip failing providers. A safe verdict permits publication after persistence. Abuse returns 422 before storage. Explicit uncertainty or safety blocks stop escalation. Invalid output, timeouts or quota failures without a usable alternative, and excess load go to private review. No scoring transaction waits for moderation. Providers can share quotas with other features.

**Decisions and ordering.** Admins conditionally update pending rows. A repeat decision is idempotent, an opposite decision returns 409 and only the first approval broadcasts. The [chat migration](server/prisma/migrations/20261227160000_chat_delivery/migration.sql) assigns a publication sequence on approval. A transaction advisory lock serializes publications per match independently of scoring. Existing approved messages retain their original IDs as cursors. `order=published` pages follow approval order, so late approvals with smaller IDs remain recoverable. The default API still paginates by submission ID. Only completed REST pages advance the browser recovery cursor. Socket frames can arrive ahead of a missing page.

The browser saves only pending IDs per fan and match. While there are pending IDs, it checks up to 50 every three seconds against an authenticated, non-cacheable status endpoint. Rejection is private. Refreshing the same browser can recover a pending decision. Clearing storage loses these local reminders. The admin queue remains available independently.

## AI and factual boundaries

[Scheduling](server/src/services/aiCoordinator.js) allows one active generation request by default. Waiting jobs prioritize questions over commentary and commentary over summaries. A bounded waiting queue, time limits, transient retries and provider cooldowns constrain work. Interactive requests can move ahead of queued jobs but cannot cancel an already running call. Chat classification runs separately from this queue.

| Work | Input and checks | Failure behavior |
|---|---|---|
| [Commentary](server/src/services/commentaryQueue.js) | The default queue holds 100 items. Dispatch occurs at four deliveries or after 6.5 seconds. Groq receives committed facts. The parser checks sequence mapping, the batter and bowler, run words, extras, wickets and allowed vocabulary. | A free OpenRouter model can take a failed batch or individually rejected lines. Unusable results receive a labelled data-based line. Validation favors accuracy at the expense of variety. |
| [Ask the Match](server/src/services/askMatch.js) | The server loads stored facts, computes answer options and accepts only a verified selection. It caches results against match state and shares concurrent identical lookups. | Unsupported questions, prompt injection and predictions are refused. A failed model cannot supply arbitrary statistics. Missing data produces an unavailable answer. |
| [Innings summaries](server/src/services/inningsSummary.js) | For a completed innings, compute candidates from persisted data. Accept exactly three distinct known IDs and render the corresponding server text. | Invalid responses or unavailable providers select the first three computed highlights. Each innings has one stored summary. |

**Voice Ask the Match.** The [voice hook](client/src/lib/useAskVoice.js) starts one browser recognition session per explicit microphone action. Interim results update the draft only. A final result remains editable. Cancellation, timeout and failed recognition restore the prior draft. Navigation, hidden mobile panels and match changes stop voice activity. The browser may process audio remotely. The application keeps only the input language preference in local storage for this feature.

Both input modes submit the same `{question}` through the [existing submitter](client/src/lib/askMatch.js) to `POST /api/matches/:id/ask`. The original question goes through the existing validation, rate limit and guardrails. A [bounded phrase list](server/src/services/askLanguage.js) maps supported Hindi and Hinglish queries to existing fact lookups. Team aliases must match stored participants. Unknown phrases get a refusal. Speech adds no provider call. [Playback formatting](client/src/lib/askSpeech.js) expands scores and overs in a temporary spoken copy. The display retains the server answer. Recognition and synthesis operate independently of score synchronization.

[Commentary persistence](server/src/services/commentaryPersistence.js) updates the intended ball idempotently. The socket update follows persistence and includes attribution. A score can appear before its text. Fallback is never credited as AI output. Teams can inspect coverage by grouping `Ball.commentarySource` and tracking nulls separately.

## Operations and security

- [Startup](server/src/server.js) validates configuration, connects Prisma and binds the HTTP port. `/api/health` reports HTTP liveness. `/api/ready`, application routes and WebSocket upgrades return 503 until the process can serve scores. Only the holder of a [session advisory lock](server/src/db/simulatorLock.js) starts the simulator and recovery workers. Each process needs a dedicated lock session plus up to ten pooled connections. A 15-second heartbeat checks ownership. Detection of a silent network failure can lag.
- On Render, the [temporary relay](server/src/services/deploymentRelay.js) follows committed `demo` balls in sequence while waiting for the old owner. It can serve traffic after seeing a new ball and while progress is less than five seconds old. It checks for commentary, summaries and rankings during the overlap. Reads add database load and latency. Lock attempts are separated by polling and a 250 ms delay. The contention budget is 120 seconds on Render and five seconds elsewhere. After acquisition, a final read closes the gap before scoring starts. There is no steady-state polling.
- The persisted match state includes the innings, participants and scoring counters. Restart resumes from the saved sequence. PostgreSQL measures the last ball’s age on its own clock so the scheduler waits only the remaining part of the interval. Recovery scans missing commentary and summaries in bounded pages up to a captured high-water mark. [Recovery yields to scoring](server/src/services/recoveryPriority.js). Restart backfill uses labelled data-based output.
- SIGINT and SIGTERM cancel pending acquisition or stop scheduling and drain the active tick. On Render the owner releases its lock before draining AI work. Sockets close with code 1001 so clients can reconnect and replay. Shutdown also closes HTTP and disconnects Prisma.
- [Production validation](server/src/runtime.js) requires a strong signing secret, verified PostgreSQL TLS, the CA certificate, fixed production pacing and explicit HTTPS browser origins. The [same policy](server/src/middleware/origins.js) controls CORS and socket upgrades. Clients without an Origin header can access public routes. Authorization still protects private actions.
- JSON requests are limited to 32 KB. Signup allows ten requests per IP per minute. Login allows 20 per IP and five per normalized email per minute. Ask allows five per IP per minute. All rate limits are in memory and reset on restart. Proxy configuration affects client IP accuracy. See [deployment](docs/deployment.md).

## Measurements and limits

The [deployed read-only benchmark and latest isolated run](docs/verification.md#production-evaluation) are recorded separately. The following **earlier** Windows runs used 50 WebSocket clients on the backend host, TLS-verified PostgreSQL and a two-second target. The earlier remote test excluded two intentional end-of-match pauses from its active intervals. The local test counts every interval, including both cycle transitions. Values are milliseconds. Generation-to-receipt ends at the client callback, before browser paint. Neither test measures the deployed path.

| Test condition | Active interval mean / P95 / max | Generation to commit mean / P95 / max | Commit to receipt mean / P95 / max | Total mean / P95 / max |
|---|---|---|---|---|
| Earlier remote Supabase, 600 s, live providers, 289 balls | 2008.58 / 2296.18 / 3706.95 | 239.44 / 569.50 / 1863.22 | 4.15 / 6.74 / 23.21 | 243.59 / 580.43 / 1875.96 |
| Local PostgreSQL, 99 s after restart, 50 balls, synthetic outcomes and 2.4 s mock provider failures | 2006.18 / 2020.96 / 2039.91 | 17.58 / 35.16 / 41.96 | 10.15 / 22.66 / 27.06 | 27.73 / 49.89 / 67.27 |

**Remote result.** All 14,450 receipts arrived in order without transaction failures, gaps or duplicates. Three of 286 active intervals exceeded three seconds. Four deliveries exceeded one second for all 50 clients, or 200 late receipts. Each was already late at commit acknowledgement. A warm query peaked at 1,362.05 ms. The measurements cannot separate network, session pooler and database delays.

**Local result.** Sequences 13–62 produced 2,500 ordered receipts. No delivery exceeded one second. Both cycle transitions met the three-second limit. The intervals between commit acknowledgements were 1,990.56 and 1,991.24 ms. PostgreSQL creation timestamps, which mark transaction start, were 2,000 and 2,004 ms apart at the same boundaries. The database contained sequences 1–62 exactly once including the setup innings. The longest stored interval including restart was 2,231 ms. The workload also covered 701 HTTP requests, prediction settlements, approved chat, Ask requests and recovery. See [verification conditions](docs/verification.md#verified-scope) for the separate ownership test.

**AI coverage.** The remote load run produced 36 AI lines and 253 fallbacks. A later one-client sample verified 30 consecutive lines from eight Groq requests. These used different configurations and quota windows. At two seconds per delivery with full four-ball batches, uninterrupted play would require about 10,800 requests per day before retries. Free capacity cannot guarantee that coverage. Team and player statistics also depend on the simplified simulator, which lacks full dismissal and fielding detail.

## Proposed scaling to 100,000 fans

**Design proposal only.** The current deployment has no Redis, independent gateway fleet or distributed rate limiter. At 100,000 viewers of one match and one delivery every two seconds, the system would average 50,000 ball sends per second, with each tick creating a burst of 100,000. Chat, commentary, heartbeat traffic and reconnects add more load.

```mermaid
flowchart LR
    Writer["One elected writer per match"] -->|Atomic score and outbox| PG[("PostgreSQL")]
    PG --> Relay["Outbox relay"]
    Relay -->|Match channels| Redis["Redis Pub/Sub"]
    Redis --> G1["WebSocket gateway A"]
    Redis --> G2["WebSocket gateway B"]
    G1 --> Fans1["Connected fans"]
    G2 --> Fans2["Connected fans"]
    PG --> Replay["Replay and snapshot service"]
    Replay --> G1
    Replay --> G2
```

1. Separate simulation, APIs, gateways and AI workers. Retain one fenced writer for each match. Persist an outbox row with the score to close the commit-to-publication crash window.
2. Publish each committed event through Redis Pub/Sub by match. Each gateway subscribes only for matches with local viewers and fans out a shared serialized message. Deduplicate by match and sequence. Keep database history authoritative because Pub/Sub cannot replay missed messages.
3. Detect missing sequences on gateways and clients. Resume from durable history, then drain newer buffered events. Coalesce identical reads, cache recent ranges and stagger reconnects to avoid a database surge. Fence stale snapshot reads by sequence.
4. Bound slow-client queues, move rate counters to shared storage, cap database connections across replicas and separate chat traffic from score delivery. Measure fan-out delay, memory per socket, reconnect recovery, egress and tail latency before increasing capacity.

This proposal needs separate infrastructure and load testing. It carries no free-tier capacity or throughput guarantee.
