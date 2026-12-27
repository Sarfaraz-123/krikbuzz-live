import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { acquireSimulatorLock } from '../src/db/simulatorLock.js'
import { browserOrigins, permitsOrigin } from '../src/middleware/origins.js'
import { sessionUrl, validateRuntime } from '../src/runtime.js'
import { createDeploymentRelay } from '../src/services/deploymentRelay.js'
import { fallbackCategory } from '../src/services/commentaryPersistence.js'

function session(acquired = true) {
  return Object.assign(new EventEmitter(), {
    connect: vi.fn().mockResolvedValue(undefined),
    query: vi.fn().mockResolvedValueOnce({ rows: [{ acquired }] }).mockResolvedValue({ rows: [{ held: true }] }),
    end: vi.fn().mockResolvedValue(undefined),
  })
}

describe('production settings', () => {
  it('rejects transaction pooling and conflicting TLS options', () => {
    const url = 'postgresql://pooler.example.test:5432/db?sslmode=verify-full'
    expect(sessionUrl(url)).toBeInstanceOf(URL)
    expect(sessionUrl(url.replace('5432', '6543'))).toBeNull()
    expect(sessionUrl(url + '&ssl=0')).toBeNull()
    expect(sessionUrl(url + '&sslmode=disable')).toBeNull()
  })

  it('requires exact secure origins, including for socket upgrades', () => {
    for (const origin of ['', '*', 'https://*.test', 'http://demo.test', 'https://demo.test/', 'https://demo.test,']) {
      expect(() => browserOrigins(origin, true)).toThrow(/BROWSER_ORIGINS/)
    }
    const origins = browserOrigins('https://demo.test, https://demo.test:444', true)
    expect(permitsOrigin(origins, 'https://demo.test:444')).toBe(true)
    expect(permitsOrigin(origins, 'https://demo.test.invalid')).toBe(false)
    expect(permitsOrigin(origins, 'null')).toBe(false)
    expect(permitsOrigin(origins, undefined)).toBe(true)
  })

  it('reports settings by name and keeps connection and JWT contents private', () => {
    const invalid = {
      NODE_ENV: 'production', JWT_SECRET: 'invalid-private-value', TRUST_PROXY: 'true',
      DATABASE_URL: 'postgres://user:never-print@localhost:6543/db?sslmode=verify-full',
      PORT: '70000', DELIVERY_INTERVAL_MS: '3000',
    }
    expect(() => validateRuntime(invalid)).toThrow(
      'Missing or invalid settings for PORT, JWT_SECRET, BROWSER_ORIGINS, TRUST_PROXY, DATABASE_URL, SUPABASE_CA_CERT_PATH, DELIVERY_INTERVAL_MS',
    )
  })

  it('keeps arbitrary provider messages out of diagnostic categories', () => {
    expect(fallbackCategory('ungrounded_or_malformed')).toBe('ungrounded_or_malformed')
    expect(fallbackCategory('groq:rate_limited,openrouter:provider_cooldown')).toBe('rate_limited')
    expect(fallbackCategory('unexpected raw provider payload')).toBe('other')
  })
})

describe('simulator ownership', () => {
  afterEach(() => vi.useRealTimers())

  it('withdraws standby readiness on a stalled stream and refuses an out-of-order handoff', async () => {
    vi.useFakeTimers()
    const player = { id: 1, name: 'Batter' }
    const ball = { seq: 8, cycle: 1, innings: 1, matchId: 'demo', createdAt: new Date(),
      striker: player, nonStriker: player, bowler: player, batRuns: 0, extras: 0 }
    const client = { query: vi.fn()
      .mockResolvedValueOnce({ rows: [{ lastSeq: 7, summary: 0 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [ball] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ ...ball, seq: 10 }] }) }
    const broadcastBall = vi.fn()
    const relay = createDeploymentRelay({ broadcastBall }, {})
    await relay.poll(client)
    expect(relay.ready()).toBe(false)
    await relay.poll(client)
    expect(relay.ready()).toBe(true)
    await vi.advanceTimersByTimeAsync(5000)
    expect(relay.ready()).toBe(false)
    await expect(relay.catchUp(client)).rejects.toThrow('Missing persisted delivery')
    expect(broadcastBall).toHaveBeenCalledOnce()
  })

  it('closes a rejected session without starting a monitor', async () => {
    vi.useFakeTimers()
    const client = session(false)
    await expect(acquireSimulatorLock(vi.fn(), client)).rejects.toMatchObject({ code: 'SIMULATOR_LOCK_UNAVAILABLE' })
    expect(client.end).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('follows the current owner and catches up only after the same session acquires the lock', async () => {
    const client = session(false)
    client.query.mockResolvedValueOnce({ rows: [{ acquired: true }] })
    const calls = []
    const unlock = await acquireSimulatorLock(vi.fn(), client, {
      waitMs: 1000, retryMs: 1,
      onBusy: (waiting) => calls.push(['waiting', waiting]),
      onAcquired: (owner) => calls.push(['owner', owner]),
    })
    expect(calls).toEqual([['waiting', client], ['owner', client]])
    expect(client.connect).toHaveBeenCalledOnce()
    expect(client.query).toHaveBeenCalledTimes(2)
    await unlock()
    expect(client.end).toHaveBeenCalledOnce()
  })

  it('closes a contended session at the retry deadline or on shutdown', async () => {
    for (const cancel of [false, true]) {
      const client = session(false)
      const controller = new AbortController()
      const lost = vi.fn()
      await expect(acquireSimulatorLock(lost, client, {
        signal: controller.signal, waitMs: cancel ? 1000 : 15, retryMs: 5,
        onBusy: () => { if (cancel) controller.abort() },
      })).rejects.toMatchObject(cancel ? { name: 'AbortError' } : { code: 'SIMULATOR_LOCK_UNAVAILABLE' })
      expect(client.end).toHaveBeenCalledOnce()
      expect(lost).not.toHaveBeenCalled()
    }
  })

  it('releases only after shutting down the ownership check', async () => {
    vi.useFakeTimers()
    const client = session()
    const lost = vi.fn()
    const release = await acquireSimulatorLock(lost, client)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(client.query.mock.calls[1][0].text).toContain('pg_locks')
    await release()
    client.emit('end')
    expect(lost).not.toHaveBeenCalled()
    expect(client.query.mock.calls[2][0].text).toContain('pg_advisory_unlock')
    expect(vi.getTimerCount()).toBe(0)
    expect(client.end).toHaveBeenCalledOnce()
  })

  it('reports lost ownership only once even if the connection subsequently ends', async () => {
    vi.useFakeTimers()
    const client = session()
    const lost = vi.fn()
    const release = await acquireSimulatorLock(lost, client)
    client.query.mockResolvedValueOnce({ rows: [{ held: false }] })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(lost).toHaveBeenCalledOnce()
    client.emit('error', new Error('closed'))
    client.emit('end')
    await release()
    expect(lost).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    expect(client.query).toHaveBeenCalledTimes(2)
  })
})
