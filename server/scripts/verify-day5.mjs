// Test-only launcher. Never load server/.env or use the application's database.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import pg from 'pg'

const random = () => randomBytes(24).toString('hex')

async function runChild(env, ...args) {
  const child = spawn(process.execPath, args, { env, stdio: 'inherit', windowsHide: true })
  await new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error('Verification process failed')))
  })
}

async function verify() {
  const { DAY5_PG_PORT, DAY5_PG_PASSWORD, DAY5_PG_USER, DAY5_PG_CA } = process.env
  if (!DAY5_PG_PASSWORD || !DAY5_PG_CA || !DAY5_PG_USER || !/^\d{1,5}$/.test(DAY5_PG_PORT)) {
    throw new Error('Set the four local DAY5_PG_* variables described in README.md')
  }
  const config = {
    host: '127.0.0.1', port: Number(DAY5_PG_PORT), database: 'postgres',
    user: DAY5_PG_USER, password: DAY5_PG_PASSWORD,
    ssl: { ca: await readFile(DAY5_PG_CA, 'utf8'), rejectUnauthorized: true },
  }
  const database = 'krikbuzz_day5_' + randomBytes(8).toString('hex')
  const admin = new pg.Client(config)
  await admin.connect()
  try {
    await admin.query('CREATE DATABASE "' + database + '"')
    console.log('New local test database', database)
    const fixture = new pg.Client({ ...config, database })
    await fixture.connect()
    try {
      // Run the repository SQL only in the new empty test database.
      const dirs = await readdir('prisma/migrations', { withFileTypes: true })
      for (const name of dirs.filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
        await fixture.query(await readFile('prisma/migrations/' + name + '/migration.sql', 'utf8'))
      }
    } finally {
      await fixture.end()
    }
    const url = new URL('postgresql://127.0.0.1:' + config.port + '/' + database + '?sslmode=verify-full')
    url.username = config.user
    url.password = config.password
    const env = {
      ...process.env, DATABASE_URL: url.href, DIRECT_URL: url.href, SUPABASE_CA_CERT_PATH: DAY5_PG_CA,
      DOTENV_CONFIG_PATH: 'logs/' + database + '.unused', JWT_SECRET: random(),
      ADMIN_EMAIL: 'moderator@example.test', ADMIN_PASSWORD: random(),
      PORT: '0', DELIVERY_INTERVAL_MS: '2000', MATCH_INTERVAL_MS: '10000',
      BROWSER_ORIGINS: 'http://localhost:5173', AI_COMMENTARY_FLUSH_MS: '1000', AI_COMMENTARY_BATCH_SIZE: '3',
      GROQ_API_KEY: '', OPENROUTER_API_KEY: '', GEMINI_API_KEY: '', DIAGNOSTICS_ENABLED: 'false',
    }
    await runChild(env, 'prisma/seed.js')
    await runChild(env, 'scripts/day5-workload.mjs', 'prime')
    await runChild(env, '--expose-gc', 'scripts/benchmark-live.mjs', 'mixed', '99', '50')
    const sessions = await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [database])
    console.log('Remaining database sessions', sessions.rows[0].n)
    assert.equal(sessions.rows[0].n, 0)
  } finally {
    await admin.end()
  }
}

verify().catch((error) => {
  console.error('Day 5 check failed', error.name, error.code ?? '')
  process.exitCode = 1
})
