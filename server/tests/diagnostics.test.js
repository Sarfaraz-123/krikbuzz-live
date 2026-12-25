import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../src/app.js'
import {
  flushDiagnosticLog,
  logDiagnostic,
  runMeasuredTransaction,
  safeErrorCategory,
  setPoolStatsProvider,
  describeConnectionUrl,
  diagnosticsEnabled,
} from '../src/diagnostics.js'

const previousEnabled = process.env.DIAGNOSTICS_ENABLED
const previousLogFile = process.env.DIAGNOSTICS_LOG_FILE
let testDirectory

afterEach(async () => {
  if (previousEnabled === undefined) delete process.env.DIAGNOSTICS_ENABLED
  else process.env.DIAGNOSTICS_ENABLED = previousEnabled
  if (previousLogFile === undefined) delete process.env.DIAGNOSTICS_LOG_FILE
  else process.env.DIAGNOSTICS_LOG_FILE = previousLogFile
  setPoolStatsProvider(null)
  vi.restoreAllMocks()
  if (testDirectory) await rm(testDirectory, { recursive: true, force: true })
  testDirectory = undefined
})

async function enableDiagnostics() {
  testDirectory = await mkdtemp(join(tmpdir(), 'krikbuzz-diagnostics-'))
  process.env.DIAGNOSTICS_ENABLED = 'true'
  process.env.DIAGNOSTICS_LOG_FILE = join(testDirectory, 'diagnostics.jsonl')
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
}

describe('opt-in diagnostics', () => {
  it('keeps diagnostics disabled unless explicitly enabled', () => {
    delete process.env.DIAGNOSTICS_ENABLED
    expect(diagnosticsEnabled()).toBe(false)
  })

  it('adds a request ID and logs only the route template and response timing', async () => {
    await enableDiagnostics()
    const response = await request(createApp()).get('/api/health')
    await flushDiagnosticLog()

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ status: 'ok' })
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/)
    const records = (await readFile(process.env.DIAGNOSTICS_LOG_FILE, 'utf8')).trim().split('\n').map(JSON.parse)
    expect(records).toContainEqual(expect.objectContaining({
      event: 'http.request',
      requestId: response.headers['x-request-id'],
      method: 'GET',
      route: '/api/health',
      status: 200,
    }))
    expect(JSON.stringify(records)).not.toContain('/api/health?')
  })

  it('records transaction phases and supported pool counts without logging raw P2028 messages', async () => {
    await enableDiagnostics()
    setPoolStatsProvider(() => ({ total: 4, idle: 2, waiting: 1, connectionString: 'must-not-be-logged' }))
    const tx = { match: { findUnique: vi.fn().mockResolvedValue({ id: 'demo' }) } }
    const prisma = { $transaction: vi.fn(async (callback) => callback(tx)) }
    await expect(runMeasuredTransaction(prisma, (transaction) => transaction.match.findUnique(), {
      operation: 'http.matches.detail',
      requestId: 'request-test-id',
      matchId: 'demo',
      options: { isolationLevel: 'RepeatableRead' },
    })).resolves.toEqual({ id: 'demo' })

    const failedPrisma = {
      $transaction: vi.fn(async () => {
        throw Object.assign(new Error('Timed out fetching a connection from pool: postgresql://private:secret@hidden'), { code: 'P2028' })
      }),
    }
    await expect(runMeasuredTransaction(failedPrisma, async () => {}, { operation: 'http.matches.scorecard' })).rejects.toMatchObject({ code: 'P2028' })
    await flushDiagnosticLog()

    const contents = await readFile(process.env.DIAGNOSTICS_LOG_FILE, 'utf8')
    const records = contents.trim().split('\n').map(JSON.parse)
    expect(records).toContainEqual(expect.objectContaining({
      event: 'db.transaction', operation: 'http.matches.detail',
      acquisitionMs: expect.any(Number), executionMs: expect.any(Number),
      commitAcknowledgementMs: expect.any(Number),
      poolAtStart: { total: 4, idle: 2, waiting: 1 },
    }))
    expect(records).toContainEqual(expect.objectContaining({
      event: 'db.transaction', operation: 'http.matches.scorecard',
      prismaCode: 'P2028', errorCategory: 'transaction_timeout', failurePhase: 'acquisition',
    }))
    expect(contents).not.toContain('private')
    expect(contents).not.toContain('secret')
    expect(contents).not.toContain('must-not-be-logged')
  })

  it('classifies P2028 using sanitized categories only', () => {
    expect(safeErrorCategory(Object.assign(new Error('Transaction already closed'), { code: 'P2028' }))).toBe('transaction_closed')
    expect(safeErrorCategory(Object.assign(new Error('something unclear'), { code: 'P2028' }))).toBe('unclassified')
    expect(safeErrorCategory(Object.assign(new Error('unrelated'), { code: 'P1001' }))).toBe('database_unreachable')
    expect(safeErrorCategory(Object.assign(new Error('certificate has expired'), { code: 'P1011' }))).toBe('tls_certificate_expired')
    expect(safeErrorCategory(Object.assign(new Error('host name does not match certificate'), { code: 'P1011' }))).toBe('tls_hostname_validation')
  })

  it('classifies SQLSTATE from raw-query adapter errors without exposing messages', () => {
    const failure = (originalCode) => ({
      code: 'P2010', meta: { driverAdapterError: { cause: { originalCode, originalMessage: 'private' } } },
    })
    expect(safeErrorCategory(failure('55P03'))).toBe('lock_unavailable')
    expect(safeErrorCategory(failure('40P01'))).toBe('deadlock')
    expect(safeErrorCategory(failure('57014'))).toBe('query_cancelled')
    expect(safeErrorCategory(failure('42601'))).toBe('sql_syntax_error')
  })

  it('reports only sanitized PostgreSQL connection mode and TLS settings', () => {
    expect(describeConnectionUrl('postgresql://private:secret@aws-0-example.pooler.supabase.com:5432/postgres?sslmode=require'))
      .toEqual({ configured: true, mode: 'session_pooler', port: '5432', tlsMode: 'require' })
  })

  it('omits diagnostic payloads while disabled', async () => {
    process.env.DIAGNOSTICS_ENABLED = 'false'
    process.env.DIAGNOSTICS_LOG_FILE = join(tmpdir(), 'krikbuzz-diagnostics-disabled.jsonl')
    logDiagnostic({ event: 'test.only', reason: 'should not be emitted' })
    await flushDiagnosticLog()
    await expect(readFile(process.env.DIAGNOSTICS_LOG_FILE, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
