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
    Mod --> Gemini["Gemini"]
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

An innings ends at 120 legal balls, ten wickets or a successful chase. The target is the first innings total plus one. After persisting the result, the server holds the final score for ten seconds, then begins another cycle under `demo`. Each new cycle keeps the match sequence and history. The two-second target compensates for elapsed work. The ten-second pause conflicts with an unconditional maximum three-second gap.

## Replay and browser state

The [HTTP history route](server/src/routes/matches.js) returns every `seq > since` in ascending order. REST and WebSockets use the same [ball serializer](server/src/services/ballEvent.js). REST adds nullable commentary metadata. The wire field `committedAt` uses the row's creation timestamp. Timing diagnostics separately measure when the server receives acknowledgement.

- The [browser session](client/src/lib/matchSync.js) loads match and scorecard snapshots with independent `lastSeq` values. It subscribes from the smaller one, advances each view only past its own watermark and refreshes authoritative snapshots at innings and cycle boundaries. The recent feed deduplicates by match and sequence and retains 50 balls.
- The server validates the browser origin, match and non-negative cursor, registers for events and captures a replay boundary. `subscribed` includes `headSeq`. It reads history in batches of 100, buffers concurrent balls, discards covered sequences and drains the remaining buffer in order before `sync_complete`. Slow or inconsistent clients are disconnected for recovery.
- [MatchConnection](client/src/lib/matchConnection.js) ignores old sequence numbers and reconnects on gaps. It advances the cursor only after successful application. Backoff includes jitter. Heartbeats remove unresponsive sockets.
- `leaderboard_update`, `chat_message`, `commentary_update` and `innings_summary` are independent events. Optional `commentarySince` requests bounded text replay. The UI can reload approved chat by message ID and rankings through REST. A replayed ball never adds points or increments scores twice in the same client state.

## Identity, predictions and chat

**Identity.** [Signup](server/src/routes/auth.js) accepts only email, password and name. It normalizes email, hashes the password with Argon2id and creates a fan. Login returns a one-hour signed JWT and public user fields. [Protected handlers](server/src/middleware/auth.js) verify the bearer token, validate its subject and reload the user before checking roles. The browser shares a session using local storage and change events. A script injection could read the token, so page integrity matters.

**Predictions.** A submission takes a match row lock and validates the live cycle and innings. The open target is the first over that has no delivery yet, through over 20. The first persisted ball locks that over even if it is a wide or no-ball. The UI restricts entry to fans. The API enforces authentication and a unique user/innings/over key without a fan-only role check. Duplicates and expired windows return 409.

The [settlement query](server/src/simulator/writeDelivery.js) totals bat runs and extras, including the just-inserted ball exactly once. The buckets are `0-5`, `6-10` and `11+`. Exact picks earn ten points, adjacent picks three and distant picks zero. At innings end, picks for unplayed overs close at zero. [Rankings](server/src/services/predictions.js) aggregate points across cycles for that match. Equal totals share a rank. An updated leaderboard is published after settlement commits.

**Chat.** Fans can post one to 500 nonblank characters. The per-user sliding window admits five messages in ten seconds, then returns 429 with `Retry-After`. [Gemini moderation](server/src/services/chatModeration.js) runs on the chat request. A safe decision allows persistence and broadcast. Abuse returns 422 before either. Uncertainty, a missing key or provider failure puts the message in a private pending queue. Admins can approve or reject pending messages. Approval publishes once, rejection remains private and conflicting repeat decisions return 409. Only approved messages are public.

## AI and factual boundaries

[Scheduling](server/src/services/aiCoordinator.js) allows one active generation request by default. Waiting jobs prioritize questions over commentary and commentary over summaries. A bounded waiting queue, time limits, transient retries and provider cooldowns constrain work. Interactive requests can move ahead of queued jobs but cannot cancel an already running call. Gemini moderation runs separately.

| Work | Input and checks | Failure behavior |
|---|---|---|
| [Commentary](server/src/services/commentaryQueue.js) | The default queue holds 100 items. Dispatch occurs at four deliveries or after 6.5 seconds. Groq receives committed facts. The parser checks sequence mapping, the batter and bowler, run words, extras, wickets and allowed vocabulary. | A free OpenRouter model can take a failed batch or individually rejected lines. Unusable results receive a labelled data-based line. Validation favors accuracy at the expense of variety. |
| [Ask the Match](server/src/services/askMatch.js) | The server loads stored facts, computes answer options and accepts only a verified selection. It caches results against match state and shares concurrent identical lookups. | Unsupported questions, prompt injection and predictions are refused. A failed model cannot supply arbitrary statistics. Missing data produces an unavailable answer. |
| [Innings summaries](server/src/services/inningsSummary.js) | For a completed innings, compute candidates from persisted data. Accept exactly three distinct known IDs and render the corresponding server text. | Invalid responses or unavailable providers select the first three computed highlights. Each innings has one stored summary. |

[Commentary persistence](server/src/services/commentaryPersistence.js) updates the intended ball idempotently. The socket update follows persistence and includes attribution. A score can appear before its text. Fallback is never credited as AI output. Teams can inspect coverage by grouping `Ball.commentarySource` and tracking nulls separately.

## Operations and security

- [Startup](server/src/server.js) validates configuration, connects Prisma and takes a [PostgreSQL advisory lock](server/src/db/simulatorLock.js) on a dedicated session before accepting traffic. The pool can use ten other connections. Another owner fails startup. A 15-second heartbeat verifies ownership. Detection of a silent network failure can lag.
- The persisted match state includes the innings, participants and scoring counters. Restart resumes from the saved head or the remaining result pause. Recovery scans missing commentary and summaries in bounded pages up to a captured high-water mark. [Recovery yields to scoring](server/src/services/recoveryPriority.js). Restart backfill uses labelled data-based output.
- SIGINT and SIGTERM stop scheduling, drain work, close sockets and HTTP, release the lock and disconnect Prisma. Hosting that overlaps two application versions can conflict with this design.
- [Production validation](server/src/runtime.js) requires a strong signing secret, verified PostgreSQL TLS, the CA certificate, fixed production pacing and explicit HTTPS browser origins. The [same policy](server/src/middleware/origins.js) controls CORS and socket upgrades. Clients without an Origin header can access public routes. Authorization still protects private actions.
- JSON requests are limited to 32 KB. Signup allows ten requests per IP per minute. Login allows 20 per IP and five per normalized email per minute. Ask allows five per IP per minute. All rate limits are in memory and reset on restart. Proxy configuration affects client IP accuracy. See [deployment](docs/deployment.md).

## Measurements and limits

Prior Windows measurements, not a deployed service-level guarantee. Both runs used 50 WebSocket clients on the backend host, TLS-verified PostgreSQL, a two-second target and two intentional inter-match pauses. The figures below include all active intervals and all client receipts. Durations are milliseconds. Generation-to-receipt ends at the client callback, before browser paint.

| Test condition | Active interval mean / P95 / max | Generation to commit mean / P95 / max | Commit to receipt mean / P95 / max | Total mean / P95 / max |
|---|---|---|---|---|
| Remote Supabase, 600 s, live providers, 289 balls | 2008.58 / 2296.18 / 3706.95 | 239.44 / 569.50 / 1863.22 | 4.15 / 6.74 / 23.21 | 243.59 / 580.43 / 1875.96 |
| Local PostgreSQL, 99 s after restart, 42 balls, synthetic outcomes and 2.4 s provider failures | 2008.26 / 2034.61 / 2040.95 | 20.89 / 43.52 / 47.86 | 11.38 / 24.48 / 43.70 | 32.27 / 63.50 / 74.31 |

**Remote result.** All 14,450 receipts arrived in order without transaction failures, gaps or duplicates. Three of 286 active intervals exceeded three seconds. Four deliveries exceeded one second for all 50 clients, or 200 late receipts. Each was already late at commit acknowledgement. A warm query peaked at 1,362.05 ms. The measurements cannot separate network, session pooler and database delays.

**Local result.** All 2,100 receipts arrived exactly once. No active interval exceeded three seconds and no receipt exceeded one second. The workload included 701 HTTP requests, prediction settlements, approved chat, Ask requests and restart recovery. The two completed-match pauses measured 10.096 and 10.045 seconds. Short tests cannot establish continuous uptime.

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
