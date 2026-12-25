import 'dotenv/config'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createApp } from './app.js'
import { getPrismaClient, disconnectPrisma } from './db/client.js'
import { logSafeError } from './logging.js'
import { describeConnectionUrl, flushDiagnosticLog, logDiagnostic, safeErrorCategory } from './diagnostics.js'
import { startSimulator, stopSimulator } from './simulator/runner.js'
import { createWebSocketHub } from './services/websocketHub.js'
import { commentaryPersistence } from './services/commentaryPersistence.js'
import { inningsSummaryService } from './services/inningsSummary.js'

function listen(server, port, host) {
  return new Promise((resolveListen, reject) => {
    const onError = (error) => reject(error)
    server.once('error', onError)
    server.listen(port, host, () => {
      server.off('error', onError)
      resolveListen()
    })
  })
}

function closeHttpServer(server) {
  if (!server.listening) return Promise.resolve()
  return new Promise((resolveClose) => server.close(resolveClose))
}

export async function startServer({
  port = Number(process.env.PORT || 3000),
  host,
  installSignalHandlers = true,
  prismaProvider = getPrismaClient,
  simulatorStarter = startSimulator,
  simulatorStopper = stopSimulator,
  commentaryPersistenceService = commentaryPersistence,
  inningsSummaryWorker = inningsSummaryService,
  disconnect = disconnectPrisma,
  appFactory = createApp,
  httpServerFactory = createServer,
  websocketHubFactory = createWebSocketHub,
} = {}) {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is required. Copy .env.example to server/.env and set it before starting.')
  }

  const prisma = prismaProvider()
  const server = httpServerFactory(appFactory())
  const websocketHub = websocketHubFactory({ server })
  let shutdownPromise
  let simulatorStarted = false
  let simulatorStartupPromise
  let commentaryPersistenceStarted = false
  let inningsSummaryStarted = false

  async function shutdown(signal) {
    if (shutdownPromise) return shutdownPromise
    if (signal) console.log(`Received ${signal}; shutting down`)
    shutdownPromise = (async () => {
      let shutdownError
      if (simulatorStartupPromise) {
        try {
          await simulatorStartupPromise
        } catch {
          // Startup reports this failure; there is no simulator to stop.
        }
      }
      try {
        if (simulatorStarted) await simulatorStopper('demo')
      } catch (error) {
        shutdownError = error
      }
      try {
        if (inningsSummaryStarted) await inningsSummaryWorker.stop()
      } catch (error) {
        shutdownError ??= error
      }
      try {
        if (commentaryPersistenceStarted) await commentaryPersistenceService.stop()
      } catch (error) {
        shutdownError ??= error
      }
      try {
        await websocketHub.close()
      } catch (error) {
        shutdownError ??= error
      }
      try {
        await closeHttpServer(server)
      } catch (error) {
        shutdownError ??= error
      }
      try {
        await disconnect()
      } catch (error) {
        shutdownError ??= error
      }
      if (shutdownError) throw shutdownError
    })()
    return shutdownPromise
  }

  try {
    await prisma.$connect()
    logDiagnostic({
      event: 'db.connected',
      runtime: describeConnectionUrl(process.env.DATABASE_URL),
      migration: describeConnectionUrl(process.env.DIRECT_URL || process.env.DATABASE_URL),
    })
    await listen(server, port, host)
    // Simulator work can mutate PostgreSQL, so it must never begin until this
    // process owns its HTTP port. A failed bind exits through the cleanup path.
    if (installSignalHandlers) {
      process.once('SIGINT', () => {
        void shutdown('SIGINT').catch((error) => logSafeError('Server shutdown failed', error))
      })
      process.once('SIGTERM', () => {
        void shutdown('SIGTERM').catch((error) => logSafeError('Server shutdown failed', error))
      })
    }
    commentaryPersistenceStarted = true
    await commentaryPersistenceService.start('demo')
    inningsSummaryStarted = true
    await inningsSummaryWorker.start('demo')
    simulatorStartupPromise = Promise.resolve()
      .then(() => simulatorStarter('demo'))
      .then((started) => {
        simulatorStarted = started !== false
        return started
      })
    await simulatorStartupPromise
    console.log(`Krikbuzz Live API listening on port ${port}`)
  } catch (error) {
    logSafeError('Server startup failed', error)
    logDiagnostic({
      event: 'server.startup_failed',
      prismaCode: typeof error?.code === 'string' ? error.code : null,
      errorCategory: safeErrorCategory(error),
    })
    await flushDiagnosticLog()
    try {
      await shutdown()
    } catch (cleanupError) {
      logSafeError('Server startup cleanup failed', cleanupError)
    }
    throw error
  }

  return { server, websocketHub, shutdown: () => shutdown() }
}

const isDirectRun = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isDirectRun) {
  try {
    await startServer()
  } catch {
    process.exitCode = 1
  }
}
