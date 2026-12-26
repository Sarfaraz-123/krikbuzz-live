import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { startServer } from '../src/server.js'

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

  it('starts the simulator only after the HTTP port is listening and drains it before Prisma disconnect', async () => {
    process.env.JWT_SECRET = 'test-secret-long-enough-for-server-tests'
    const calls = []
    let httpServer
    const prisma = { $connect: vi.fn(async () => { calls.push('connect') }) }
    const started = await startServer({
      port: 0,
      installSignalHandlers: false,
      prismaProvider: () => prisma,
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
    expect(calls).toEqual(['connect', 'commentary-start', 'summary-start', 'simulator-start:true'])
    await started.shutdown()
    expect(calls).toEqual(['connect', 'commentary-start', 'summary-start', 'simulator-start:true', 'simulator-stop', 'summary-stop', 'commentary-stop', 'websocket-close', 'disconnect'])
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
