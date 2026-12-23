import 'dotenv/config'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@prisma/client'
import pg from 'pg'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { currentDatabaseContext, describeConnectionUrl, diagnosticsEnabled, logDiagnostic, safeErrorCategory, setPoolStatsProvider } from '../diagnostics.js'
import { logSafeError } from '../logging.js'

let prisma
let pool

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
  let runtimeUrl
  try {
    ca = readFileSync(resolve(process.cwd(), caCertPath), 'utf8')
    runtimeUrl = new URL(connectionString)
  } catch {
    throw new Error('The configured Supabase root CA certificate could not be read; verify SUPABASE_CA_CERT_PATH.')
  }
  if (runtimeUrl.searchParams.get('sslmode') !== 'verify-full') {
    throw new Error('DATABASE_URL must use sslmode=verify-full when verified Supabase TLS is configured.')
  }
  // node-postgres parses connection-string SSL fields after PoolConfig and can
  // replace its `ssl` object. Remove those URL fields after validating the
  // mode, then pass the CA and certificate verification explicitly.
  runtimeUrl.searchParams.delete('sslmode')
  runtimeUrl.searchParams.delete('sslrootcert')

  pool = new pg.Pool({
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
  setPoolStatsProvider(() => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }))
  logDiagnostic({
    event: 'db.connection_config',
    adapter: 'PrismaPg',
    runtime: describeConnectionUrl(process.env.DATABASE_URL),
    migration: describeConnectionUrl(process.env.DIRECT_URL || process.env.DATABASE_URL),
  })

  const adapter = new PrismaPg(pool, { disposeExternalPool: true, onPoolError })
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
