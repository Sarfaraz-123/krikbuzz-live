import 'dotenv/config'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@prisma/client'
import pg from 'pg'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { currentDatabaseContext, describeConnectionUrl, diagnosticsEnabled, logDiagnostic, monotonicNow, safeErrorCategory, setPoolStatsProvider } from '../diagnostics.js'
import { logSafeError } from '../logging.js'
import { sessionUrl } from '../runtime.js'

let prisma
let pool

function poolStats() {
  return { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }
}

// PrismaPg obtains an interactive transaction connection before issuing BEGIN.
// Time the checkout separately, including a new TLS handshake on a cold pool.
class MeasuredPool extends pg.Pool {
  connect(callback) {
    const context = currentDatabaseContext()
    if (!context || !diagnosticsEnabled()) return super.connect(callback)
    const start = monotonicNow()
    const poolAtStart = poolStats()
    const record = () => {
      logDiagnostic({
        event: 'db.checkout', ...context, poolAtStart, poolAtEnd: poolStats(),
        durationMs: monotonicNow() - start,
      })
    }
    if (!callback) return super.connect().finally(record)
    return super.connect((...args) => {
      record()
      callback(...args)
    })
  }
}

export function createSessionClient() {
  getPrismaClient()
  return new pg.Client(pool.options)
}

// Benchmark only. The probe uses an independent, warm connection so a pool
// wait or TLS handshake cannot be mistaken for a warm database round trip.
export async function openDatabaseProbe() {
  const client = createSessionClient()
  client.on('error', (error) => logSafeError('Database probe failed', error))
  await client.connect()
  return {
    async sample() {
      const start = monotonicNow()
      await client.query('SELECT 1')
      const durationMs = monotonicNow() - start
      const { rows } = await client.query(`
        SELECT count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS blocked
        FROM pg_stat_activity
        WHERE datname = current_database() AND usename = current_user
          AND pid <> pg_backend_pid() AND state = 'active'`)
      return { durationMs, blocked: rows[0].blocked, poolAtEnd: poolStats() }
    },
    close: () => client.end(),
  }
}

export function getPrismaClient() {
  if (prisma) return prisma

  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw new Error('DATABASE_URL is required for database-backed routes.')
  }

  const caCertPath = process.env.SUPABASE_CA_CERT_PATH
  if (!caCertPath) {
    throw new Error('SUPABASE_CA_CERT_PATH must point to the Supabase root CA certificate for verified TLS.')
  }
  let ca
  try {
    ca = readFileSync(resolve(process.cwd(), caCertPath), 'utf8')
  } catch {
    throw new Error('The configured Supabase root CA certificate could not be read; verify SUPABASE_CA_CERT_PATH.')
  }
  const runtimeUrl = sessionUrl(connectionString)
  if (!runtimeUrl) {
    throw new Error('DATABASE_URL requires direct or session mode and sslmode=verify-full without conflicting SSL options.')
  }
  // node-postgres parses connection-string SSL fields after PoolConfig and can
  // replace its `ssl` object. Remove those URL fields after validating the
  // mode, then pass the CA and certificate verification explicitly.
  runtimeUrl.searchParams.delete('sslmode')
  runtimeUrl.searchParams.delete('sslrootcert')

  pool = new MeasuredPool({
    // Retain warm sessions for scoring and a concurrent worker across the
    // ten-second pause. The pool still opens connections only on demand.
    min: 2,
    keepAlive: true,
    connectionString: runtimeUrl.toString(),
    ssl: { ca, rejectUnauthorized: true },
  })
  const onPoolError = (error) => {
    logSafeError('PostgreSQL pool error', error)
    logDiagnostic({
      event: 'db.pool_error',
      errorName: typeof error?.name === 'string' ? error.name : 'Error',
      prismaCode: typeof error?.code === 'string' ? error.code : null,
      errorCategory: safeErrorCategory(error),
    })
  }
  setPoolStatsProvider(poolStats)
  logDiagnostic({
    event: 'db.connection_config',
    adapter: 'PrismaPg',
    runtime: describeConnectionUrl(process.env.DATABASE_URL),
    migration: describeConnectionUrl(process.env.DIRECT_URL || process.env.DATABASE_URL),
  })

  // In session mode the backend stays attached. Name only the two fixed
  // delivery query shapes so pg can reuse them without sending the SQL again.
  const session = describeConnectionUrl(connectionString).mode === 'session_pooler'
  const adapter = new PrismaPg(pool, {
    disposeExternalPool: true, onPoolError,
    statementNameGenerator: session ? ({ sql }) => {
      if (!sql.includes('WITH locked AS MATERIALIZED') || !sql.includes('INSERT INTO "Ball"')) return undefined
      return sql.includes('UPDATE "Prediction"') ? 'delivery_settlement' : 'delivery'
    } : undefined,
  })
  prisma = new PrismaClient({
    adapter,
    ...(diagnosticsEnabled() ? { log: [{ emit: 'event', level: 'query' }] } : {}),
  })
  if (diagnosticsEnabled()) {
    prisma.$on('query', (event) => {
      const context = currentDatabaseContext() ?? {}
      // Record only a statement class and target. Never persist SQL or parameters.
      const statementType = /^\s*([a-z]+)/i.exec(event.query || '')?.[1]?.toUpperCase() || 'OTHER'
      logDiagnostic({
        event: 'db.statement',
        operation: context.operation || 'unattributed',
        operationId: context.operationId || null,
        step: context.step || null,
        requestId: context.requestId || null,
        matchId: context.matchId || null,
        statementType,
        target: typeof event.target === 'string' ? event.target : null,
        durationMs: Number.isFinite(event.duration) ? event.duration : null,
      })
    })
  }
  return prisma
}

export async function disconnectPrisma() {
  if (!prisma) return
  await prisma.$disconnect()
  prisma = undefined
  pool = undefined
  setPoolStatsProvider(null)
}
