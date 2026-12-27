# Verification guide

[Setup and commands](../README.md#verification) · [Performance evidence](../ARCHITECTURE.md#measurements-and-limits) · [Production checks](deployment.md#database-and-release-checks)

## Verified scope

On Windows with Node 22.24.0 and npm 10.9.9, the current suites passed 224 backend and 101 frontend tests. Prisma client generation, schema validation, both lint checks and the Vite production build passed. These checks used no live AI calls.

With the production bundle in Chrome and a local fixture, the previous result appeared in both views at 9.4 seconds and disappeared by 10.35 seconds. The live score stayed separate and the historical result remained available. Eight tested widths from 320 to 1440 px had no horizontal overflow.

A local rolling-restart test used two Node processes sharing a new TLS PostgreSQL fixture and no provider keys. Both bound dynamic ports on `0.0.0.0`. A loopback TLS proxy verified HTTPS, WSS, exact health JSON, allowed and rejected origins and ordered replay. Readiness changed from 503 to 200 after fresh scores arrived. During 61 seconds of overlap, repeated database checks saw one granted simulator lock. The replacement took ownership in 279 ms. Its existing socket stayed connected. The handoff and subsequent clean restart gaps were 2,032 ms and 2,011 ms. All 38 database sequences were consecutive. The Windows harness triggered the Node SIGTERM handler via IPC. A real Render rollout remains unverified.

Earlier browser checks covered eight viewport widths. A separate keyboard test used the production client bundle with local fixtures at 390 px. Chrome exposed named tables, regions, navigation, the Ask textbox and a polite live region. The skip link, focus indicator and panel activation worked with Tab, Enter and Space. End-to-end screen reader testing remains open.

An earlier read-only aggregate over 165 stored `demo` summaries found exactly three nonempty highlights in all seven AI selections and all 158 fallback summaries. The [summary tests](../server/tests/inningsSummary.test.js) also reject repeated or unknown highlight IDs. See [timing evidence](../ARCHITECTURE.md#measurements-and-limits) for the separate load tests.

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
| `verify:chat-db` | Creates test users and messages, mocks moderation and cleans up rows. |
| `verify:chat-gemini` | Exercises the configured moderation provider and uses temporary database records. |
| `verify:ai-providers` | Contacts provider catalogs. `AI_PROVIDER_PROBE=true` also requests generation. |
| `verify:commentary-ai` | Reads a stored ball and requests Groq generation. |
| `verify:commentary-e2e` | Observes the running match via WebSocket and compares saved commentary with events. `COMMENTARY_VERIFY_WS_URL` overrides the WebSocket base. The service itself may consume quota. |
| `verify:commentary-live` | Starts a real scoring run and appends deliveries using configured providers. Requires exclusive simulator ownership. |
