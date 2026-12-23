# Krikbuzz Live client

This Vite app is the React match centre for Krikbuzz Live. `/matches` loads persisted match summaries from the API. `/matches/:id` loads authoritative match and scorecard snapshots, seeds a bounded recent-delivery feed from REST, then uses the sequence-aware WebSocket stream for replay and live updates.

## Local development

Install dependencies from the repository root:

```bash
(cd client && npm ci)
(cd server && npm ci)
```

Start one backend in a terminal:

```bash
(cd server && npm run dev)
```

Start Vite in a second terminal:

```bash
(cd client && npm run dev)
```

By default Vite proxies `/api` and `/ws` to `http://127.0.0.1:3000`. Set `KRIKBUZZ_DEV_PROXY_TARGET` in the shell if the backend uses another origin. `client/.env.example` documents optional public `VITE_API_BASE_URL` and `VITE_WS_BASE_URL` origins for deployments where the services use separate origins. To use them, copy it to `client/.env.local` and set scheme and host only, before building. Vite embeds `VITE_` values in the browser bundle; never put credentials, tokens, database URLs, or provider keys there. HTTPS pages select `wss://` automatically.

## Synchronization

- `src/lib/api.js` centralizes native Fetch requests, cancellation, response validation, and API errors.
- `src/lib/useMatches.js` loads match rows and refreshes on focus and every 30 seconds. It keeps the last successful rows visible after a refresh error and exposes retry.
- `src/lib/matchSync.js` coordinates match and scorecard snapshots, a one-time recent history request, per-view `lastSeq` watermarks, delivery updates, and boundary refreshes.
- `src/lib/matchConnection.js` validates WebSocket frames, advances a match-wide cursor only after event processing succeeds, suppresses duplicates, detects gaps, and reconnects with bounded exponential backoff and jitter.

The detail and scorecard endpoints can have different sequence watermarks. The socket starts from the lower watermark so replay covers both snapshots. Events update only views whose watermark is older than the event; REST history populates the commentary feed but does not affect totals. Innings/cycle transitions and terminal innings deliveries trigger an authoritative refresh. The feed merges by match ID and sequence and retains up to 50 events; it initially renders 15 and has a local “Load more deliveries” control. On mobile, Live, Scorecard, and Commentary tabs only hide inactive panels. They do not recreate the match session or issue another request.

The visual system uses centralized Midnight Teal tokens: navy teal `#102D32`, primary teal `#0D9488`, deep teal `#0F766E`, pale slate `#F1F5F4`, and white card surfaces. Semantic delivery and status colours remain distinct. Match details are single-column below 1024px and use a 60/40 scorecard/commentary split on wider screens. Batting and bowling scorecards use compact traditional columns with right-aligned numeric headings and values. The first-innings CRR tile stays compact on mobile. The batting table derives total extras from authoritative batting and innings totals; it does not invent a category breakdown. Scorecard tables fit the available width in the normal mobile layout and keep contained horizontal scrolling as a fallback. Delivery indicators are shared between the current-over strip, Live preview, and Commentary.

The scorecard API does not provide extras categories, maidens, or reliable participation information for a did-not-bat section. It provides dismissal counts, so the UI shows `Out` for recorded dismissals and only shows `Not out` for a batter with faced balls and no dismissal recorded. Fall of wickets is omitted because the client retains only the latest 50 delivery events and cannot claim a complete list.

Backend delivery events carry a one-based `over` plus a legal-ball-derived `ball`. The feed uses the shared formatter to display `(over - 1).ball` (for example, backend `over: 20, ball: 6` displays `19.6`). The “Current over” heading keeps the one-based ordinal, and illegal deliveries retain the backend’s repeated ball number.

The main application never falls back to test fixtures when the service is unavailable. Contract-shaped fixtures remain under `src/data/fixtures.js` for component tests.

## Checks

From the repository root:

```bash
(cd client && npm run test)
(cd client && npm run lint)
(cd client && npm run build)
(cd server && npm test)
```

The client test command reuses the Vitest installation in `server/`. Frontend tests use mocked REST responses and controlled WebSocket callbacks; they do not connect to Supabase. Responsive browser verification at 320–1440px and the Phase 2.6 backend stability/load verification remain outstanding. See the root [README](../README.md) for backend setup, API contracts, limitations, and the manual end-to-end checklist.
