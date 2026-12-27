# Verification guide

[Setup and commands](../README.md#verification) · [Performance evidence](../ARCHITECTURE.md#measurements-and-limits) · [Production checks](deployment.md#database-and-release-checks)

## Verified scope

On Windows with Node 22.24.0 and npm 10.9.9, the current suites passed 275 backend and 132 frontend tests. Prisma client generation, schema validation, both lint checks and the Vite production build passed. These checks used no live AI calls.

In an earlier Chrome check with a local fixture, the previous result appeared in both views at 9.4 seconds and disappeared by 10.35 seconds. The live score stayed separate and the historical result remained available. Eight tested widths from 320 to 1440 px had no horizontal overflow.

An earlier local rolling-restart test used two Node processes sharing a new TLS PostgreSQL fixture and no provider keys. Both bound dynamic ports on `0.0.0.0`. A loopback TLS proxy verified HTTPS, WSS, exact health JSON, allowed and rejected origins and ordered replay. Readiness changed from 503 to 200 after fresh scores arrived. During 61 seconds of overlap, repeated database checks saw one granted simulator lock. The replacement took ownership in 279 ms. Its existing socket stayed connected. The handoff and subsequent clean restart gaps were 2,032 ms and 2,011 ms. All 38 database sequences were consecutive. The Windows harness triggered the Node SIGTERM handler via IPC. A real Render rollout remains unverified.

Earlier browser checks covered eight viewport widths. A separate keyboard test used the production client bundle with local fixtures at 390 px. Chrome exposed named tables, regions, navigation, the Ask textbox and a polite live region. The skip link, focus indicator and panel activation worked with Tab, Enter and Space. End-to-end screen reader testing remains open.

An earlier read-only aggregate over 165 stored `demo` summaries found exactly three nonempty highlights in all seven AI selections and all 158 fallback summaries. The [summary tests](../server/tests/inningsSummary.test.js) also reject repeated or unknown highlight IDs. See [timing evidence](../ARCHITECTURE.md#measurements-and-limits) for the separate load tests.

## Voice Ask the Match

The [component tests](../client/src/components/AskVoice.test.jsx) use simulated speech APIs. The [service tests](../server/tests/askMatch.test.js) compare supported Hindi and Hinglish phrases with English lookups and check refusals. Neither suite needs a microphone or provider key.

The built frontend ran locally in headless Chrome against fixture data and mocked speech at 320, 360, 390, 430, 768, 1024, 1280 and 1440 px. Listening caused no change in panel height, horizontal overflow or runtime errors. Mobile tab cancellation and reduced motion passed. The existing Vercel page used HTTPS, exposed the speech interfaces and allowed microphone access under its page policy. This check requested no permission and predates the voice release. Physical microphone capture, recognition accuracy and audible output still need device testing.

### Manual voice checks

1. Release the API with its shared phrase matcher before the frontend. Voice adds no migration or deployment variable. Observe the [separate chat prerequisites](deployment.md#chat-rollout) if releasing both together.
2. On desktop and mobile, open the [HTTPS match page](https://krikbuzz-live-three-vert.vercel.app/matches/demo) and select Commentary. Verify there is no permission prompt or automatic playback on page load. Check Tab, Enter, Escape and reduced motion.
3. Type a draft, click the microphone, deny permission and verify the draft survives. Enable microphone access for this origin, retry, speak and cancel. The original draft should return. Confirm the device stops capturing on navigation and when leaving the mobile tab.
4. Dictate “What is the score?” in English (India). Verify live transcript edits, automatic end of speech, the stop button and a maximum 15-second session. Edit the result. Confirm the browser sends no Ask request until submission and sends a single JSON question with no audio. Check scores continue to update.
5. Select Hindi, reload, dictate “स्कोर क्या है?” and check the text before asking. Try “Score kya hai?” if mixed speech is recognized. Compare with typing the same text at the same match state. Unsupported phrases may be refused. Answers remain in English.
6. Play and stop an answer. Check that 123/4 and 15.2 overs sound like 123 for four wickets and 15 overs and two balls. Turn on **Read answers aloud**. Confirm a new answer plays once, recording stops playback and API failures stay silent. Test an unsupported browser with typed questions.

[Recognition](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition) and [synthesis](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesis) support varies by browser, device, installed language voices, service access and permission. Some browsers require a fresh gesture for playback. Do not assume offline processing.

## Production evaluation

On 27 December 2026 the public Vercel and Render services ran the previous release. The checks below used read-only endpoints and WebSocket subscriptions. The new chat code, Ask adjustment and title change still need a [coordinated release](deployment.md#chat-rollout). No signed-in writes, public abuse tests or production Ask calls were made. Commentary was outside this evaluation.

### Hosted stream

Run this [observer](../server/scripts/verify-production-stream.mjs) from `server/` only against an authorized deployment. It opens groups of five sockets up to 50, starts two sequences behind the current head, checks readiness, stops on health errors or sustained stalls, then closes its subscriptions. It uses no server diagnostics.

```powershell
$env:LOAD_TEST_BASE_URL = 'https://krikbuzz-live-odhj.onrender.com'
$env:WS_LOAD_ORIGIN = 'https://krikbuzz-live-three-vert.vercel.app'
npm.cmd run verify:production-stream
```

For the timed run, use `npm.cmd run verify:production-stream -- --database-clock` **instead** with trusted read access to the same PostgreSQL database, verified TLS and the generated Prisma client. This adds clock and timestamp SELECTs. Without calibration the observer reports ordering and cadence only.

**50 clients × 30 live balls** from 22851 through 22880 produced **1,500 of 1,500** receipts. Zero missing, duplicate, out-of-order, replayed-in-window or REST-inconsistent events. One client disconnected during an over at 22884. It replayed 22885 and 22886 before live 22887. No sockets remained open.

| Deployed measurement in ms | Samples | Mean | P50 | P95 | P99 | Max | Above threshold |
|---|---:|---:|---:|---:|---:|---:|---|
| Stored delivery intervals | 29 | 2000.34 | 2000 | 2002 | 2003 | 2003 | 0 over 3000 |
| Inter-arrival intervals across clients | 1450 | 2004.19 | 1999.82 | 2054.40 | 2082.79 | 2262.74 | 0 over 3000 |
| Estimated database start to socket callback | 1500 | 97.35 | 86.88 | 136.60 | 219.13 | 345.90 | 0 deliveries over 1000 within clock bounds |

The wire field `committedAt` maps to `Ball.createdAt`, a PostgreSQL transaction-start timestamp. The observer matched these fields and sampled database UTC five times before and after the window. The estimated database clock lead was 845.83 ± 107.29 ms using request/response bounds, assuming a stable clock. Even the upper estimate was 453.19 ms. This excludes pre-transaction work and browser paint. **Absolute generation-to-receipt and commit acknowledgement timing remain unverified in production.** A short window from one observer cannot guarantee sustained service.

### Fan chat and moderation

- The old client left notices visible, cleared newer edits and lacked a private decision channel. Submission-ID replay skipped older posts approved after newer IDs. An aggregate read found 13 pending among 20 demo messages. The database does not retain the cause of each decision.
- Google lists [Helium](https://ai.google.dev/gemini-api/docs/models/gemini-helium) with structured output. Both models appeared in the configured catalog. One old SDK call returned review after 8,020 ms and a direct Helium request timed out at 5,007 ms. The original single-provider path escalated failures to admin review. Invalid credentials or an unavailable model were not established. These local probes cannot attribute the production backlog.
- The revised classifier uses [Flash-Lite](https://ai.google.dev/gemini-api/docs/models) with [minimal thinking](https://ai.google.dev/gemini-api/docs/thinking) under the [free allocation](https://ai.google.dev/gemini-api/docs/pricing). A one-second server timeout header was rejected with HTTP 400. A local abort timer now bounds the wait separately. One Flash-Lite call timed out and another took 1,184 ms. Groq 20B and OpenRouter Free returned 429 in probes. Groq 120B returned a valid classification in about 812 ms.
- **Real providers, isolated local database.** Three ordinary messages in English, Hinglish and Hindi were approved by Groq 120B after Gemini timeout or cooldown. POST times were 1,515, 936 and 499 ms, mean 983.33 ms, one over a second. Server publication took 1,501, 933 and 495 ms. The earlier 8,020 ms observation was classification only. This small sample is neither a controlled speedup ratio nor deployed end-to-end latency. A separate Windows-to-Supabase check saw a 1,618 ms cold query and 154–213 ms warm reads. Render may differ.
- **Isolated tests.** Two Chrome profiles at 390 and 1280 px, with a 110 ms mock classifier, displayed a new approval in the second browser within 238 ms. A late approval appeared once after reload. A rejection stayed private, 422 feedback expired and no script exceptions occurred. With two unresponsive mock providers, a separate POST entered private review in 1,985 ms. A score arrived 1,937 ms after the preceding one and health returned in 21 ms while the request was outstanding.
- The [API](../server/tests/chat.test.js), [classifier](../server/tests/chatModeration.test.js) and [browser tests](../client/src/components/ChatPanel.test.jsx) cover 401/403, 422 before persistence, 429 countdown, CORS, ambiguity, provider failures, drafts, private results, scroll position and replay. The loopback database test exercised conflicting admin decisions. A separate fixture verified unchanged legacy rows and publication order 1, 3, 4, 2 when message 2 was approved last. No migration was applied to Supabase.

### Evaluation evidence

Weights are maximums supplied by the organizer. Status describes the evidence collected, without assigning a score.

| Area | Weight | Status | Scope and evidence |
|---|---:|---|---|
| Identity and roles | 10 | PASS locally | Signup, normalized duplicate email, Argon2id, JWT expiry, authorization, session restore and logout. Public anonymous access to prediction history and the moderation queue returned 401. Privileged writes were exercised only in isolation. |
| Live scoring | 12 | PASS in sample | Recomputed 512 consecutive deployed balls spanning two cycle transitions, 483 eligible strike rotations, 6 wides, 10 no-balls and 25 wickets. Checked batting, bowling and current rate against the first-innings scorecard at 23838 and verified 20 completed targets and margins. Tie and required rate cases are covered locally. Wickets appear in the feed and dismissals in the card. There is no separate fall-of-wickets table. |
| Realtime | 20 | PARTIAL | Hosted completeness, cadence and active-over replay passed. Exact generation delay and public performance during moderation are unverified. |
| Predictions and leaderboard | 15 | PASS locally | Isolated PostgreSQL and tests cover next-over eligibility, first-ball lock including extras, concurrent uniqueness, 10/3/0 settlement once, refresh, ranks, ties and cycle-specific innings. The leaderboard accumulates across cycles. The API permits authenticated accounts and the UI restricts entry to fans. Hosted leaderboard GET worked. |
| Chat | Unspecified | PARTIAL | Approved public history was readable. New moderation, retry, decision and publication paths passed isolated tests. Production rollout remains pending. |
| Ask the Match | Unspecified | PASS locally | [Tests](../server/tests/askMatch.test.js) cover score, top scorer, bowling, target, required rate, legal balls remaining, result, cycle context, refusals, injection and provider failure. Only computed options may be returned. No live provider quality claim. |
| Engineering | 15 | PARTIAL | Mobile 390 px direct navigation and reload, two 101 upgrades, three live events, no overflow, HTTP errors or script exceptions on the deployed page. Local lint, builds, tests, Prisma validation and both dependency audits passed. Full assistive technology and post-release checks remain open. |
| Extras | Up to 30 | PARTIAL | All 40 recent public innings summaries contained three highlights, 7 AI selections and 33 labelled fallbacks. Completed results were available. Banner timing, admin actions, restart and handover are evidenced locally. A live rolling deployment is unverified. Redis remains a [proposal](../ARCHITECTURE.md#proposed-scaling-to-100000-fans). |

The fresh 99-second **isolated** run combined 50 clients, 701 HTTP requests, chat, predictions, Ask and simulated provider failures. It received 2,500/2,500 ordered events for sequences 13–62. Ten missed balls replayed in order and a missing summary was recovered. No failed ticks, gaps, duplicates or threshold violations were observed. The two cycle gaps between commit acknowledgements were 1,968.48 and 1,992.12 ms. Mean / P95 / maximum latency in ms was 12.21 / 22.50 / 38.61 to commit, 7.67 / 17.51 / 25.59 from commit to receipt and 19.88 / 40.07 / 56.18 overall. This uses local PostgreSQL and shortened synthetic innings. See [earlier remote results](../ARCHITECTURE.md#measurements-and-limits) for previously observed violations.

## Local regression tests

Install both packages and generate the Prisma client first. The frontend test script uses the server's Vitest installation. The normal suites use fixtures, controlled sockets and mocked services. They do not require a running simulator. Keep provider credentials out of the test environment. There is no separate server lint package. Use the client’s Oxlint installation for both projects.

From `server/`, this subset exercises the public contracts, scoring, moderation and provider failure paths. Run the full suites before a release.

```powershell
npm.cmd test -- tests/app.test.js tests/deployment.test.js tests/server.test.js tests/matches.test.js tests/websocket.test.js tests/scoring.test.js tests/simulator.test.js tests/predictions.test.js tests/chat.test.js tests/askMatch.test.js tests/inningsSummary.test.js
```

| Area | What to check |
|---|---|
| Health and authentication | Exact health object, signup and login response keys, fan-only signup, invalid bearer tokens and admin-only simulation. |
| Scoring and stream | Strict `since` semantics, REST/WS ball parity, sequence gaps, overs, extras, wickets, rate calculations and chase completion. Disconnect during replay and cross an innings and a match cycle. |
| Fan activity | Duplicate and late predictions return 409. Leaderboard includes tied ranks. Approved messages are visible once. Abuse returns 422, excessive messages return 429 and provider failures leave private pending items. |
| AI | Hold a provider request open through another delivery. Check rejection of incorrect players and results, refusal of unsupported questions and exactly three distinct summary highlights. Count fallback and pending lines separately. |
| Browser | Test list, match, Live, Scorecard and Commentary at 320, 360, 390, 430, 768, 1024, 1280 and 1440 px. Try Tab, Enter and Space, the skip link, labelled tables and Ask. Check loading, empty, offline and retry states. Verify sign-out across chat and predictions. |

## Performance checks

There are three different ways to exercise the system. Choose the one matching the environment. All commands below run from `server/`.

### Attach to an existing service

The [README load examples](../README.md#verification) attach to the running backend. Use only an endpoint you control. The following variables belong in the invoking shell.

| npm script | Purpose and options |
|---|---|
| `verify:rest-load` | Read-only HTTP load with increasing concurrency. Configure `LOAD_TEST_BASE_URL` and `LOAD_TEST_TIMEOUT_MS`. |
| `verify:delivery-cadence` | Stream receipt gaps and innings/cycle transitions. Configure `LOAD_TEST_BASE_URL`, optional `LOAD_TEST_WS_URL`, `CADENCE_MATCH_ID`, `CADENCE_EVENTS` and `CADENCE_TIMEOUT_MS`. |
| `verify:websocket-load` | Same-host timing for up to 50 sockets. Configure `WS_LOAD_CLIENTS`, `WS_LOAD_EVENTS`, `WS_LOAD_REPLAY_BEHIND` and `WS_LOAD_TIMEOUT_MS`. Point `DIAGNOSTICS_LOG_FILE` at the running backend's private JSONL file if using a custom path. |

A cadence check alone cannot establish generation-to-receipt latency. Never subtract monotonic timestamps from different machines. For public acceptance, instrument the running service and synchronized external clients. Keep all 50 subscribed for at least ten minutes, record both database intervals and delivery receipt latency, and report total, mean, P95, maximum and misses. Include every interval in the three-second check. Report cycle transitions separately as well.

### Isolated concurrent workload

`npm run verify:day5` is the existing isolated workload command. It requires a separate TLS-enabled PostgreSQL cluster on `127.0.0.1`, a user with database creation permission and private shell variables `DAY5_PG_USER`, `DAY5_PG_PASSWORD`, `DAY5_PG_PORT` and `DAY5_PG_CA`. The certificate must cover the loopback address.

The [launcher](../server/scripts/verify-day5.mjs) creates a new database, applies the migration SQL there and seeds only that fixture. It disables external keys. Do not point it at a shared environment. It retains the test database. The [workload](../server/scripts/day5-workload.mjs) forces short innings at ordinary pacing, restarts the backend, runs 50 observers with delayed AI failures and checks recovery, ranking, moderation and resource cleanup. The launcher uses four-ball batches and a 6,500 ms flush deadline. The benchmark requires at least two cycle transitions and checks PostgreSQL timestamps as well as commit acknowledgements.

### Standalone timing benchmark

`benchmark:live` owns an application process and **writes deliveries**. Use a disposable, preconfigured test database with no other simulator. Run one mode at a time. Leave provider keys empty for offline verification.

```powershell
npm.cmd run benchmark:live -- simulator 45 5
npm.cmd run benchmark:live -- recovery 45 5
npm.cmd run benchmark:live -- normal 600 50
```

Arguments are mode, seconds and clients. The first mode isolates scoring, the second adds recovery and normal mode enables background work. Normal mode can consume AI quota when keys are set. The [Windows wrapper](../server/scripts/benchmark-live.ps1) accepts the same three arguments and requests that Windows stay awake during the run. Keep generated JSON and JSONL diagnostics under the ignored `server/logs/` directory.

## Explicit integration tools

These tools are outside the default test suite. Review their [source](../server/scripts/) and permissions before using them. Never run a writing test against the shared demo.

| npm script | Side effects |
|---|---|
| `verify:predictions-db` | Requires `RUN_PREDICTIONS_DB_VERIFY=1`. Creates and cleans up database fixtures. |
| `verify:chat-db` | Requires `NODE_ENV=test` and isolated PostgreSQL on `127.0.0.1`. Creates test users and messages, mocks moderation and cleans up rows. |
| `verify:chat-gemini` | Same isolation requirements as `verify:chat-db`. Sends classification requests to Gemini only and uses temporary database records. |
| `verify:ai-providers` | Contacts provider catalogs. `AI_PROVIDER_PROBE=true` also requests generation. |
| `verify:commentary-ai` | Reads a stored ball and requests Groq generation. |
| `verify:commentary-e2e` | Observes the running match via WebSocket and compares saved commentary with events. `COMMENTARY_VERIFY_WS_URL` overrides the WebSocket base. The service itself may consume quota. |
| `verify:commentary-live` | Starts a real scoring run and appends deliveries using configured providers. Requires exclusive simulator ownership. |
