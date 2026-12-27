import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { startServer as startWithLock } from '../src/server.js'

// Unit tests use fake Prisma clients and must never lock a configured database.
const startServer = (options) => startWithLock({ acquireLock: async () => async () => {}, ...options })

const originalJwtSecret = process.env.JWT_SECRET
const runningServers = new Set()

afterEach(async () => {
  for (const server of runningServers) {
    if (!server.listening) continue
    await new Promise((resolve) => server.close(resolve))
  }
  runningServers.clear()
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET
  else process.env.JWT_SECRET = originalJwtSecret
  vi.restoreAllMocks()
})

function makeServerFactory(onCreate = () => {}) {
  return () => {
    const server = createServer((_request, response) => response.end('ok'))
    runningServers.add(server)
    onCreate(server)
    return server
  }
}

describe('HTTP server lifecycle', () => {
  it('releases signal listeners on repeated server shutdown', async () => {
    process.env.JWT_SECRET = 'test-only-server-lifecycle'
    const signals = ['SIGINT', 'SIGTERM']
    const counts = () => signals.map((signal) => process.listenerCount(signal))
    const baseline = counts()
    const noop = async () => {}
    for (let run = 0; run < 2; run++) {
      const app = await startServer({
        port: 0, host: '127.0.0.1', prismaProvider: () => ({ $connect: noop }),
        simulatorStarter: async () => false, disconnect: noop,
        commentaryPersistenceService: { start: noop, stop: noop },
        inningsSummaryWorker: { start: noop, stop: noop },
      })
      await app.shutdown()
      expect(counts()).toEqual(baseline)
    }
  })

  it('stops before accessing the database when JWT_SECRET is absent', async () => {
    delete process.env.JWT_SECRET
    const prismaProvider = vi.fn()
    await expect(startServer({ prismaProvider })).rejects.toThrow(/JWT_SECRET/)
    expect(prismaProvider).not.toHaveBeenCalled()
  })

  it('gates readiness on live progress and catches up before starting the next writer', async () => {
    process.env.JWT_SECRET = 'test-only-server-handoff'
    const calls = []
    const noop = async () => {}
    const player = { id: 1, name: 'Player' }
    let head = 5
    const client = {
      async query({ text, values }) {
        if (text.includes('FROM "Match"')) return { rows: [{ lastSeq: head, summary: 0 }] }
        if (!text.includes('FROM "Ball" b') || values[0] === head) return { rows: [] }
        return { rows: [{ seq: head, cycle: 2, innings: 1, matchId: 'demo', createdAt: new Date(),
          striker: player, nonStriker: player, bowler: player, batRuns: 1, extras: 0 }] }
      },
    }
    let server
    const request = (path) => fetch(`http://127.0.0.1:${server.address().port}/api/${path}`)
    const app = await startServer({
      port: 0, host: '127.0.0.1', rollingDeploy: true, installSignalHandlers: false,
      prismaProvider: () => ({ $connect: noop }), disconnect: noop,
      httpServerFactory(handler) {
        server = createServer(handler)
        runningServers.add(server)
        return server
      },
      websocketHubFactory: () => ({ close: noop, broadcastBall: (event) => calls.push(event.seq) }),
      acquireLock: async (_lost, _session, { waitMs, onBusy, onAcquired }) => {
        expect(waitMs).toBe(120_000)
        expect(await (await request('health')).text()).toBe('{"status":"ok"}')
        await onBusy(client)
        expect((await request('ready')).status).toBe(503)
        expect((await request('matches')).status).toBe(503)
        head++
        await onBusy(client)
        await onBusy(client)
        expect((await request('ready')).status).toBe(200)
        expect(calls).toEqual([6])
        head++
        await onAcquired(client)
        return async () => { calls.push('release') }
      },
      simulatorStarter: async () => { calls.push('start'); return true },
      simulatorStopper: async () => { calls.push('stop') },
      commentaryPersistenceService: { start: () => calls.push('recovery'), stop: () => calls.push('drain') },
      inningsSummaryWorker: { start: noop, stop: noop },
    })
    try {
      expect(await (await request('ready')).json()).toEqual({ status: 'ready' })
      expect(calls).toEqual([6, 7, 'recovery', 'start'])
    } finally {
      await app.shutdown()
    }
    expect(calls.slice(-3)).toEqual(['stop', 'release', 'drain'])
  })

  it('closes the listener on lock rejection before starting background work', async () => {
    process.env.JWT_SECRET = 'test-only-second-server'
    const start = vi.fn()
    const disconnect = vi.fn()
    await expect(startServer({
      port: 0, prismaProvider: () => ({ $connect: async () => {} }),
      acquireLock: async () => { throw new Error('already owned') },
      commentaryPersistenceService: { start }, inningsSummaryWorker: { start },
      simulatorStarter: start, disconnect, httpServerFactory: makeServerFactory(),
    })).rejects.toThrow('already owned')
    expect(start).not.toHaveBeenCalled()
    expect([...runningServers][0].listening).toBe(false)
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('stops the live runner and exits unsuccessfully on lost database ownership', async () => {
    process.env.JWT_SECRET = 'test-only-server-owner'
    const originalExit = process.exitCode
    const noop = async () => {}
    const stop = vi.fn()
    const release = vi.fn()
    const disconnect = vi.fn()
    let lost
    const app = await startServer({
      port: 0, host: '127.0.0.1', prismaProvider: () => ({ $connect: noop }),
      acquireLock: async (onLost) => { lost = onLost; return release },
      simulatorStarter: async () => true, simulatorStopper: stop, disconnect,
      commentaryPersistenceService: { start: noop, stop: noop },
      inningsSummaryWorker: { start: noop, stop: noop },
    })
    try {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      lost()
      expect(process.exitCode).toBe(1)
      await vi.waitFor(() => expect(disconnect).toHaveBeenCalledOnce())
      expect(stop).toHaveBeenCalledWith('demo')
      expect(release).toHaveBeenCalledOnce()
      expect(app.server.listening).toBe(false)
    } finally {
      process.exitCode = originalExit
      await app.shutdown()
    }
  })

  it('starts the simulator only after the HTTP port is listening and drains it before Prisma disconnect', async () => {
    process.env.JWT_SECRET = 'test-secret-long-enough-for-server-tests'
    const calls = []
    let httpServer
    const prisma = { $connect: vi.fn(async () => { calls.push('connect') }) }
    const started = await startServer({
      port: 0,
      installSignalHandlers: false,
      prismaProvider: () => prisma,
      acquireLock: async () => {
        calls.push('lock')
        return async () => { calls.push('unlock') }
      },
      disconnect: async () => { calls.push('disconnect') },
      simulatorStarter: async () => {
        calls.push(`simulator-start:${httpServer.listening}`)
        return true
      },
      simulatorStopper: async () => { calls.push('simulator-stop') },
      commentaryPersistenceService: {
        start: async () => { calls.push('commentary-start') },
        stop: async () => { calls.push('commentary-stop') },
      },
      inningsSummaryWorker: { start: async () => { calls.push('summary-start') }, stop: async () => { calls.push('summary-stop') } },
      appFactory: () => () => {},
      httpServerFactory: makeServerFactory((server) => { httpServer = server }),
      websocketHubFactory: () => ({ close: async () => { calls.push('websocket-close') } }),
    })

    expect(httpServer.listening).toBe(true)
    expect(calls).toEqual(['connect', 'lock', 'commentary-start', 'summary-start', 'simulator-start:true'])
    await started.shutdown()
    expect(calls).toEqual(['connect', 'lock', 'commentary-start', 'summary-start', 'simulator-start:true', 'simulator-stop', 'websocket-close', 'summary-stop', 'commentary-stop', 'unlock', 'disconnect'])
    expect(httpServer.listening).toBe(false)
  })

  it('does not start the simulator when the configured port cannot be bound', async () => {
    process.env.JWT_SECRET = 'test-secret-long-enough-for-server-tests'
    const occupied = createServer((_request, response) => response.end('occupied'))
    runningServers.add(occupied)
    await new Promise((resolve) => occupied.listen(0, '127.0.0.1', resolve))
    const port = occupied.address().port
    const calls = []
    const prisma = {
      $connect: vi.fn(async () => { calls.push('connect') }),
      $transaction: vi.fn(),
    }
    const simulatorStarter = vi.fn(async () => { calls.push('simulator-start'); return true })

    await expect(startServer({
      port,
      host: '127.0.0.1',
      installSignalHandlers: false,
      prismaProvider: () => prisma,
      disconnect: async () => { calls.push('disconnect') },
      simulatorStarter,
      simulatorStopper: async () => { calls.push('simulator-stop') },
      appFactory: () => () => {},
      httpServerFactory: makeServerFactory(),
      websocketHubFactory: () => ({ close: async () => { calls.push('websocket-close') } }),
    })).rejects.toMatchObject({ code: 'EADDRINUSE' })

    expect(simulatorStarter).not.toHaveBeenCalled()
    expect(calls).toEqual(['connect', 'websocket-close', 'disconnect'])
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  it('waits for simulator shutdown before disconnecting Prisma and makes shutdown idempotent', async () => {
    process.env.JWT_SECRET = 'test-secret-long-enough-for-server-tests'
    const calls = []
    let releaseStop
    const stopped = new Promise((resolve) => { releaseStop = resolve })
    const started = await startServer({
      port: 0,
      installSignalHandlers: false,
      prismaProvider: () => ({ $connect: async () => {} }),
      disconnect: async () => { calls.push('disconnect') },
      simulatorStarter: async () => true,
      simulatorStopper: async () => { calls.push('stop-begin'); await stopped; calls.push('stop-end') },
      commentaryPersistenceService: { start: async () => {}, stop: async () => {} },
      inningsSummaryWorker: { start: async () => {}, stop: async () => {} },
      appFactory: () => () => {},
      httpServerFactory: makeServerFactory(),
      websocketHubFactory: () => ({ close: async () => { calls.push('websocket-close') } }),
    })

    const firstShutdown = started.shutdown()
    const secondShutdown = started.shutdown()
    await Promise.resolve()
    expect(calls).toEqual(['stop-begin'])
    releaseStop()
    await Promise.all([firstShutdown, secondShutdown])
    expect(calls).toEqual(['stop-begin', 'stop-end', 'websocket-close', 'disconnect'])
  })
})
