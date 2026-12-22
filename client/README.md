# Krikbuzz Live client

This Vite app is the fixture-backed Phase 2.4 match-centre preview. It has `/matches` and `/matches/:id` routes with responsive scoreboards, scorecards, and a deterministic delivery feed. It does not call the backend or open a WebSocket connection; Phase 2.5 will connect the UI.

From the repository root:

```bash
(cd client && npm ci)
(cd server && npm ci)
(cd client && npm run dev)
```

Open the local URL printed by Vite. The match list and `demo-classic` completed example are fixture data. The fixtures mirror the existing Express match, scorecard, and WebSocket event response shapes.

Run the frontend checks from the repository root:

```bash
(cd client && npm run test)
(cd client && npm run lint)
(cd client && npm run build)
```

Client tests reuse the Vitest version installed by the server package. `src/lib/matchConnection.js` is tested independently with an injected WebSocket transport; the page does not instantiate it yet. See the root [README](../README.md) for backend setup, API contracts, architecture, and Phase 2.5 integration notes.
