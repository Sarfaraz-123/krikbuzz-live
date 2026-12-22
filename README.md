# Krikbuzz Live

A live cricket match centre built for India AI Open 2026, Round 2.

## Day 1 setup

1. Install Node.js 22 LTS and PostgreSQL (or provision a PostgreSQL database).
2. In `server/.env`, set the Supabase session-pooler `DATABASE_URL`, `DIRECT_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD`. Do not overwrite other local values. `DIRECT_URL` can use the direct endpoint when IPv6 (or Supabase's IPv4 add-on) is available; on IPv4-only networks, use the session-pooler URL for both variables. Use the exact host and username from the Supabase Dashboard Connect dialog, require TLS with `sslmode=require`, and URL-encode reserved characters in the database password. Add the AI provider key locally when needed. Never commit `server/.env`.
3. Install the client and server dependencies from their directories.
4. From `server`, run `npm run db:generate`, `npm run db:migrate`, and `npm run seed`.
5. Start the backend with `npm run dev` in `server`, then the client with `npm run dev` in `client`.

The server starts one persistent simulator automatically after connecting to the database. The public demo match ID is `demo`. The health endpoint is `GET /api/health` and returns exactly `{"status":"ok"}`.

## Layout

- `client/` — React + Vite app.
- `server/src/app.js` — importable Express app and routes.
- `server/src/server.js` — HTTP listener, WebSocket hub and simulator startup.
- `server/prisma/` — schema, migrations and idempotent seed.
- `server/tests/` — API contract and cricket scoring tests.

## Configuration and known setup dependency

The app requires a reachable PostgreSQL database to run migrations, seed data, or start the simulator. It uses Supabase only as the PostgreSQL host; Prisma, the custom match simulator, and the app's own authentication remain in the server. The repository contains an example environment file, never real credentials. Gemini is the initial AI provider proposal; the app should keep its AI provider interface replaceable.
