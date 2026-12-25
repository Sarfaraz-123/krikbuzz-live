import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

let poolStatsProvider = () => null
let logQueue = Promise.resolve()
const databaseContext = new AsyncLocalStorage()

const allowedFields = new Set([
  'event', 'requestId', 'method', 'route', 'status', 'durationMs', 'operation', 'matchId',
  'acquisitionMs', 'executionMs', 'commitAcknowledgementMs', 'failurePhase', 'prismaCode',
  'errorCategory', 'poolAtStart', 'poolAtEnd', 'phase', 'cycle', 'innings', 'seq', 'since',
  'headSeq', 'batchSize', 'replayBatchCount', 'replayDurationMs', 'connectedClients', 'recipients', 'deliveryGapMs',
  'previousCycle', 'previousInnings', 'configuredIntervalMs', 'deliveryIntervalMs', 'success',
  'generatedAtNs', 'commitAcknowledgedAtNs', 'publishedAtNs', 'transactionDurationMs',
  'broadcastStartedAtNs', 'broadcastCompletedAtNs',
  'cycleInitializationMs', 'timeSinceCompletionMs', 'adapter', 'runtime', 'migration',
  'mode', 'port', 'tlsMode', 'configured', 'parseable', 'count', 'errorName', 'reason',
  'failureSinceLastCommit', 'gapPhase',
  'retryAttempt', 'retryDelayMs',
  'selected', 'enqueued', 'pages', 'pageSize', 'highWaterSeq', 'recovered', 'highWaterId', 'blocked',
  'source', 'persistenceDurationMs', 'retryElapsedMs', 'reconciled', 'serverMs',
  'operationId', 'step', 'statementType', 'target', 'queryCount', 'databaseCode', 'databaseErrorShape', 'databasePosition',
])

function safePoolStats(stats) {
  if (!stats || typeof stats !== 'object') return null
  const output = {}
  for (const key of ['total', 'idle', 'waiting']) {
    if (Number.isSafeInteger(stats[key]) && stats[key] >= 0) output[key] = stats[key]
  }
  return output
}

function sanitizeDiagnosticEvent(event) {
  const safe = {}
  for (const [key, value] of Object.entries(event ?? {})) {
    if (!allowedFields.has(key)) continue
    if (key === 'poolAtStart' || key === 'poolAtEnd') {
      safe[key] = safePoolStats(value)
    } else if (typeof value === 'string') {
      safe[key] = value.slice(0, key === 'requestId' ? 64 : 160)
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      safe[key] = value
    } else if (typeof value === 'boolean' || value === null) {
      safe[key] = value
    } else if (key === 'runtime' || key === 'migration') {
      safe[key] = value && typeof value === 'object' ? {
        configured: value.configured === true,
        ...(typeof value.mode === 'string' ? { mode: value.mode } : {}),
        ...(typeof value.port === 'string' ? { port: value.port } : {}),
        ...(typeof value.tlsMode === 'string' ? { tlsMode: value.tlsMode } : {}),
        ...(typeof value.parseable === 'boolean' ? { parseable: value.parseable } : {}),
      } : null
    }
  }
  return safe
}

export function diagnosticsEnabled() {
  return process.env.DIAGNOSTICS_ENABLED === 'true'
}

export function createRequestId() {
  return randomUUID()
}

export function monotonicNow() {
  return performance.now()
}

export function monotonicNs() {
  return process.hrtime.bigint().toString()
}

export function currentDatabaseContext() {
  return databaseContext.getStore() ?? null
}

function withDatabaseContext(context, work) {
  return databaseContext.run({ ...currentDatabaseContext(), ...context }, work)
}

export async function measureDatabaseOperation(callback, {
  operation,
  operationId,
  step,
  requestId = null,
  matchId = null,
} = {}) {
  if (!diagnosticsEnabled()) return callback()
  const id = operationId ?? randomUUID()
  const startedAt = monotonicNow()
  try {
    const result = await withDatabaseContext({ operation, operationId: id, step, requestId, matchId }, async () => callback())
    logDiagnostic({
      event: 'db.operation', operation, operationId: id, step, requestId, matchId,
      success: true, durationMs: rounded(monotonicNow() - startedAt),
    })
    return result
  } catch (error) {
    logDiagnostic({
      event: 'db.operation', operation, operationId: id, step, requestId, matchId,
      success: false, durationMs: rounded(monotonicNow() - startedAt), databaseCode: databaseErrorCode(error),
      prismaCode: typeof error?.code === 'string' ? error.code : null,
      errorCategory: safeErrorCategory(error),
    })
    throw error
  }
}

export function setPoolStatsProvider(provider) {
  poolStatsProvider = typeof provider === 'function' ? provider : () => null
}

export function readPoolStats() {
  try {
    return poolStatsProvider()
  } catch {
    return null
  }
}

function rounded(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : null
}

export function databaseErrorCode(error) {
  const cause = error?.meta?.driverAdapterError?.cause
  const code = [error?.meta?.code, cause?.originalCode, cause?.code, error?.cause?.code]
    .find((value) => typeof value === 'string' && /^[0-9A-Z]{5}$/.test(value))
  return code ?? null
}

export function safeErrorCategory(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const databaseCode = databaseErrorCode(error)
  if (databaseCode === '55P03') return 'lock_unavailable'
  if (databaseCode === '40P01') return 'deadlock'
  if (databaseCode === '57014') return 'query_cancelled'
  if (code === 'P2010') {
    if (databaseCode === '42601') return 'sql_syntax_error'
    if (databaseCode === '42P01') return 'sql_missing_relation'
    if (databaseCode === '42703') return 'sql_missing_column'
    if (databaseCode === '42804' || databaseCode === '42P18') return 'sql_type_error'
    return 'raw_query_error'
  }
  if (code === 'P2024') return 'connection_pool_timeout'
  if (code === 'P1001') return 'database_unreachable'
  if (code === 'P1002') return 'database_timeout'
  if (code === 'P1011') {
    const message = typeof error?.message === 'string' ? error.message.toLowerCase() : ''
    if (/self.signed/.test(message)) return 'tls_self_signed_certificate'
    if (/expired/.test(message)) return 'tls_certificate_expired'
    if (/unable to verify|unable to get issuer|issuer certificate|certificate chain/.test(message)) return 'tls_untrusted_certificate_authority'
    if (/hostname|host name|altname|does not match/.test(message)) return 'tls_hostname_validation'
    if (/certificate/.test(message)) return 'tls_certificate_validation'
    if (/handshake|protocol|tls alert/.test(message)) return 'tls_handshake'
    return 'tls_connection_error'
  }
  if (code === 'P1017' || ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code) || /^08\d{3}$/.test(code)) {
    return 'connection_failure'
  }
  if (code !== 'P2028') return null
  const message = typeof error.message === 'string' ? error.message.toLowerCase() : ''
  if (/timed?\s*out|timeout|exceeded.{0,20}time|unable to start.{0,30}transaction/.test(message)) return 'transaction_timeout'
  if (/already closed|closed transaction|transaction not found|no longer valid/.test(message)) return 'transaction_closed'
  if (/connection|socket|server closed/.test(message)) return 'connection_or_pool'
  return 'unclassified'
}

function diagnosticLogPath() {
  return resolve(process.env.DIAGNOSTICS_LOG_FILE || 'logs/diagnostics.jsonl')
}

export function logDiagnostic(event) {
  if (!diagnosticsEnabled()) return

  const safeEvent = sanitizeDiagnosticEvent(event)
  const line = `${JSON.stringify({ timestamp: new Date().toISOString(), ...safeEvent })}\n`
  const filePath = diagnosticLogPath()
  logQueue = logQueue.then(async () => {
    await mkdir(dirname(filePath), { recursive: true })
    await appendFile(filePath, line, { encoding: 'utf8', mode: 0o600 })
  }).catch((error) => {
    const code = typeof error?.code === 'string' ? ` code=${error.code}` : ''
    console.error(`Diagnostic log write failed: ${error?.name || 'Error'}${code}`)
  })
}

export async function flushDiagnosticLog() {
  await logQueue
}

export function routeTemplate(req) {
  const routePath = req.route?.path
  if (typeof routePath !== 'string') return 'unmatched'
  return `${req.baseUrl || ''}${routePath}` || '/'
}

export function diagnosticsMiddleware(req, res, next) {
  const requestId = createRequestId()
  req.diagnosticRequestId = requestId
  if (!diagnosticsEnabled()) return next()

  const startedAt = monotonicNow()
  res.setHeader('x-request-id', requestId)
  res.once('finish', () => {
    logDiagnostic({
      event: 'http.request',
      requestId,
      method: req.method,
      route: routeTemplate(req),
      status: res.statusCode,
      durationMs: rounded(monotonicNow() - startedAt),
    })
  })
  return next()
}

export async function runMeasuredTransaction(prisma, callback, {
  operation,
  operationId = randomUUID(),
  requestId = null,
  matchId = null,
  options,
} = {}) {
  const transact = options === undefined
    ? (work) => prisma.$transaction(work)
    : (work) => prisma.$transaction(work, options)
  if (!diagnosticsEnabled()) return transact(callback)

  const startedAt = monotonicNow()
  const poolAtStart = readPoolStats()
  let callbackStartedAt
  let callbackFinishedAt

  const details = (completedAt, error = null) => ({
    event: 'db.transaction',
    operation,
    operationId,
    requestId,
    matchId,
    acquisitionMs: rounded((callbackStartedAt ?? completedAt) - startedAt),
    executionMs: callbackStartedAt === undefined
      ? null
      : rounded((callbackFinishedAt ?? completedAt) - callbackStartedAt),
    databaseCode: databaseErrorCode(error),
    commitAcknowledgementMs: callbackFinishedAt === undefined ? null : rounded(completedAt - callbackFinishedAt),
    durationMs: rounded(completedAt - startedAt),
    failurePhase: error ? callbackStartedAt === undefined ? 'acquisition' : callbackFinishedAt === undefined ? 'execution' : 'commit' : null,
    prismaCode: typeof error?.code === 'string' ? error.code : null,
    errorCategory: error ? safeErrorCategory(error) : null,
    poolAtStart,
    poolAtEnd: readPoolStats(),
  })

  try {
    const result = await withDatabaseContext({ operation, operationId, requestId, matchId }, () => transact(async (tx) => {
      callbackStartedAt = monotonicNow()
      const value = await callback(tx)
      callbackFinishedAt = monotonicNow()
      return value
    }))
    logDiagnostic(details(monotonicNow()))
    return result
  } catch (error) {
    logDiagnostic(details(monotonicNow(), error))
    throw error
  }
}

export function describeConnectionUrl(value, fallbackSslMode = '') {
  if (!value) return { configured: false }
  try {
    const url = new URL(value)
    const hostname = url.hostname.toLowerCase()
    const port = url.port || '5432'
    let mode = 'other'
    if (hostname.includes('pooler')) {
      mode = port === '6543' ? 'transaction_pooler' : port === '5432' ? 'session_pooler' : 'pooler_other'
    } else if (hostname.startsWith('db.') || hostname.includes('.supabase.co')) {
      mode = 'direct_or_custom'
    }
    return {
      configured: true,
      mode,
      port,
      tlsMode: url.searchParams.get('sslmode') || url.searchParams.get('ssl') || fallbackSslMode || 'not_explicit',
    }
  } catch {
    return { configured: true, parseable: false }
  }
}
