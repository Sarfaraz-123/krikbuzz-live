# Phase 5.3.1 verification on Windows

**Strict performance acceptance failed.** The 600-second live-provider run produced 289 new deliveries (18,548–18,836) and 14,450 matching receipts on 50 loopback WebSocket clients. There were zero failed transactions, retries, missing events, duplicates, out-of-order events, score mismatches or socket errors. A separate reconnect replayed ten balls in order.

- **Cadence** exceeded three seconds in 3 of 286 active intervals. The longest was 3,706.95 ms. Two planned match pauses are accounted for separately.
- **Score latency** exceeded one second for 4 of 289 deliveries. All 50 clients were late on each of those deliveries, accounting for 200 of 14,450 receipts. All four had already exceeded one second by the time the server received the commit acknowledgement.
- **Remote database latency** remains a constraint. The independent warm query peaked at 1,362.05 ms. The longest delay from commit acknowledgement to client receipt was 23.21 ms. The measurements cannot isolate the network, pooler and database contributions.

## Controlled comparisons

Times are in milliseconds. Cadence counts use active intervals. Receipt times start at generation. Tests used the same Windows machine and a remote Supabase session pooler with verified TLS. WebSocket clients ran locally. These observations do not cover browser rendering or public WebSocket latency.

| Run | Seconds | Clients | Balls | Over 3 s | Interval mean | Interval P95 | Interval max | Receipt P95 | Receipt max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Previous run supplied by owner | 600 | 5 | 82 | 13/81 | 7348.94 | 8200.38 | 256966.83 | 1844.61 | unavailable |
| Two statements, simulator only | 45 | 5 | 22 | 0/21 | 1995.18 | 2165.19 | 2167.91 | 458.53 | 465.41 |
| Two statements, original recovery | 45 | 5 | 22 | 0/21 | 2004.10 | 2143.66 | 2216.39 | 402.16 | 410.56 |
| Two statements, throttled recovery | 45 | 5 | 22 | 0/21 | 2006.11 | 2332.32 | 2571.28 | 505.75 | 819.64 |
| Two statements, fallback | 600 | 50 | 285 | 9/283 | 2069.13 | 2484.12 | 6988.40 | 776.97 | 4797.17 |
| Guarded writes, fallback and standby | 600 | 50 | 287 | 2/285 | 2054.28 | 2264.55 | 17622.00 | 483.40 | 1754.35 |
| Guarded writes, live providers | 600 | 50 | 289 | 3/286 | 2008.58 | 2296.18 | 3706.95 | 580.43 | 1875.96 |
| Guarded writes, simulator only | 45 | 50 | 22 | 0/21 | 1979.50 | 2146.33 | 2152.49 | 421.48 | 508.17 |
| Guarded writes, recovery enabled | 45 | 50 | 22 | 0/21 | 1981.63 | 2091.93 | 2095.63 | 258.88 | 413.91 |

The owner reported 20 P2028 errors and one P2010. The original logs and pause breakdown were unavailable. The original 8,628-row recovery backlog had already cleared. The first remote preflight found just one outstanding commentary row. The original recovery control processed 41 rows and one summary. Throttled recovery handled 22 rows in four pages in each of the two recovery controls that used it. These successive windows had different network conditions. They do not establish that recovery caused the earlier outage.

## Final live-provider timings

| Metric (ms) | Samples | Min | Mean | P95 | Max | Violations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Active commit interval | 286 | 369.60 | 2008.58 | 2296.18 | 3706.95 | 3 over 3000 |
| Active PostgreSQL createdAt interval | 286 | 366.00 | 2010.57 | 2286.00 | 3302.00 | 3 over 3000 |
| All intervals including pauses | 288 | 369.60 | 2075.07 | 2371.03 | 11628.57 | 5 over 3000 |
| Generation to commit acknowledgement | 289 | 152.22 | 239.44 | 569.50 | 1863.22 | 4 over 1000 |
| Acknowledgement to client | 14450 | 1.35 | 4.15 | 6.74 | 23.21 | 0 over 1000 |
| Generation to client | 14450 | 155.12 | 243.59 | 580.43 | 1875.96 | 200 over 1000 |
| Scoring pool checkout | 289 | 0.05 | 0.12 | 0.22 | 1.37 | — |
| Independent warm SELECT 1 | 199 | 158.00 | 240.84 | 584.43 | 1362.05 | — |
| Server lock/read sample | 289 | 0.05 | 0.22 | 0.31 | 6.08 | — |
| Server write sample | 289 | 0.11 | 0.27 | 0.89 | 3.25 | — |
| Implicit transaction including acknowledgement | 282 | 151.81 | 228.33 | 455.97 | 1821.99 | — |
| Explicit acquisition including BEGIN | 7 | 162.48 | 339.64 | 1349.25 | 1349.25 | — |
| Explicit lock/read round trip | 7 | 157.14 | 172.44 | 197.04 | 197.04 | — |
| Explicit write round trip | 7 | 165.69 | 177.41 | 194.41 | 194.41 | — |
| Explicit callback execution | 7 | 325.27 | 350.46 | 368.15 | 368.15 | — |
| Explicit commit acknowledgement | 7 | 146.95 | 176.65 | 235.43 | 235.43 | — |
| Explicit transaction total | 7 | 666.11 | 866.74 | 1861.95 | 1861.95 | — |
| Live commentary persistence | 289 | 146.18 | 204.49 | 306.67 | 2026.89 | — |

There were two completed-match pauses. The full gaps were 11,628.57 and 11,540.11 ms, including 10,000 ms each of intentional waiting. The three other long intervals remained in active measurements. The first commit took 2,041.84 ms from startup and the trailing observation window was 338.39 ms. PostgreSQL createdAt records transaction start. Commit acknowledgement uses a monotonic clock. Implicit transactions return their response and commit acknowledgement together. Only explicit transactions expose separate COMMIT timings. Acquisition includes checkout. Server-side samples cover work up to the SQL timing expressions.

| Sequence | Active gap (ms) | Generation to acknowledgement (ms) | Checkout (ms) | Server lock sample (ms) | Server write sample (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 18591 | 3706.95 | 1863.22 | 0.16 | 0.106 | 0.285 |
| 18793 | 3212.70 | 1360.18 | 0.08 | 0.152 | 0.135 |
| 18798 | 2793.94 | 1235.89 | 0.10 | 0.162 | 0.134 |
| 18822 | 3271.15 | 1822.47 | 0.09 | 0.141 | 0.127 |

At 18,591 starting an explicit transaction took 1,349.25 ms before the lock read. Near 18,822 the independent warm query took 1,052.62 and 1,362.05 ms. The pool peaked at ten connections and 41 queued requests, but none of 289 scoring checkouts saw existing waiters. No blocked sessions were observed in 199 successful probes. The client spent most of the slow intervals waiting for the remote database path. These samples cannot separate transport, pooler, commit flush and host scheduling delays precisely. A single round trip can exceed the one-second budget. Test an always-awake host near the Supabase region and compare the direct endpoint over IPv6 if available. See [Supabase connection modes](https://supabase.com/docs/guides/database/connecting-to-postgres).

## AI coverage and persistence

Deterministic fallback supplied **253 of 289 commentary lines (87.54%)**. AI supplied 36 (12.46%). Fallback reasons included 130 validation outcomes, 63 rate limits, 56 cooldowns and four other outcomes. Two of three summaries used deterministic highlights. Neither queue overflowed. The control jobs used no live providers.

The final read-only audit verified all 989 new balls (17,892–18,880), including the controls, against recomputed runs, wickets and legal balls. All ten touched innings matched. No commentary or summaries were pending. The database held cycle 80, sequence 18,880 at the time of that audit.

## Additional failures and recovery

The two-statement normal run had nine active misses without transaction failures. At 18,033 the application spent 3,625.27 ms on the write and 1,160.11 ms awaiting COMMIT. The server sample through the write was 2.932 ms. The maximum checkout was 1.60 ms. This motivated single-statement guarded writes and session-specific reuse of the two fixed query shapes.

The guarded fallback run retained a 17,622.00 ms gap at 18,479. Windows recorded idle Modern Standby, disconnected standby networking at 22:07:18 IST and wake at 22:07:27 IST. Both pooled sessions and the separate probe reset. The write failed with P2010. The scheduled 1,000 ms retry started after 1,013.04 ms, checked out a connection in 907.76 ms and verified the head under lock before writing. First attempted generation to acknowledgement took about 2,655 ms. The successful-attempt percentiles alone omit that penalty. There were 47 probe errors after the reset. Another active gap at 18,539 lasted 3,109.12 ms. The final run used a temporary [Windows availability request](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-setthreadexecutionstate), released on exit. The benchmark now reconnects a failed probe and reports first-attempt latency separately.

Fault injection used an isolated TLS-verified local PostgreSQL 17.12 database. Ten occupied connections reproduced acquisition P2028 after 2,017.03 ms. Default deadline expiration reproduced execution and commit P2028 after 5,223.65 and 5,211.66 ms. An invalid cast reproduced P2010 with SQLSTATE 22P02. The earlier owner's P2010 cause remains unknown. A deliberate row lock measured 905.48 ms inside PostgreSQL. A lost response after an actual commit and a stale write attempt produced 252 appended balls and 252 ordered publications. A separate prediction check included a wide, a final-ball bucket change, early all-out and unplayed-over closure. It awarded 10, 10, 0 and 0 points, closed all predictions and started the chase at 44.

## Repository and checks

The clean clone on `main` at `c75c1c7` had no local Day 5 work. Supabase had four applied migrations and the checkout had three. PostgreSQL statement statistics retained the original index migration SQL. Commit `bc4c84a` contains the recovered migration, scoring optimizations, benchmark tools and regression tests.

The checkpoint recheck found the schema up to date. All four Git migration files matched their applied SHA-256 checksums exactly. The three older Windows working copies matched after CRLF normalization. The recovered `20261225090000_drop_redundant_ball_match_seq_index` file matched byte for byte in both Git and the checkout (`88a1f4aa4de83c5eaca72203e9f4a5a6f02d518b9b2cd902868392afe4cf9c25`). No Supabase DDL, seeding, data deletion or migration history edits were performed.

Phase 5.3.1 verification used Prisma 7.10.1. Backend tests passed 193/193 and frontend tests passed 100/100. The production build, Prisma validation, migration status and whitespace checks passed.

### Windows limitations

- Node.js and npm were absent from the default PATH. Verification used portable Node.js 22.24.0 and npm 10.9.9 from a temporary directory outside Git. A fresh shell needs Node.js 22 on its PATH.
- The private `JWT_SECRET` was unset. The benchmarks used temporary process-only secrets. Regular server startup requires a private signing secret.
- Windows Application Control blocked the locked Oxlint 1.99 native binding. Oxlint 1.98 checked 34 client files and 15 changed server files without findings. Lint with the locked version remains unverified.
- The machine's restricted PowerShell execution policy prevents direct execution of the benchmark wrapper. The npm command works with `npm.cmd` and requires the host to stay awake through the run.

The benchmark JSON and JSONL outputs are local under the ignored server/logs directory. The live-provider report is benchmark-normal-1798216799659.json. See the [Windows benchmark instructions](../README.md#phase-531-timing-checks-on-windows).
