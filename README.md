# Krikbuzz Live

A live cricket match centre built for India AI Open 2026, Round 2.

## Day 1 setup

1. Install Node.js 22 LTS and PostgreSQL (or provision a PostgreSQL database).
2. Copy `.env.example` to `server/.env` and set the pooled runtime `DATABASE_URL`, direct migration `DIRECT_URL`, `JWT_SECRET`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD`. Add the AI provider key locally when needed. Never commit `server/.env`.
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

The app requires a reachable PostgreSQL database to run migrations, seed data, or start the simulator. For Neon, use the pooled connection for the running app and a direct connection for Prisma migrations. The repository contains an example environment file, never real credentials. Gemini is the initial AI provider proposal; the app should keep its AI provider interface replaceable.
