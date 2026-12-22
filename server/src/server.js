import 'dotenv/config'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createApp } from './app.js'
import { getPrismaClient, disconnectPrisma } from './db/client.js'
import { logSafeError } from './logging.js'
import { startSimulator, stopSimulator } from './simulator/runner.js'
import { createWebSocketHub } from './services/websocketHub.js'

function listen(server, port) {
  return new Promise((resolveListen, reject) => {
    const onError = (error) => reject(error)
    server.once('error', onError)
    server.listen(port, () => {
      server.off('error', onError)
      resolveListen()
    })
  })
}

function closeHttpServer(server) {
  if (!server.listening) return Promise.resolve()
  return new Promise((resolveClose) => server.close(resolveClose))
}

export async function startServer({ port = Number(process.env.PORT || 3000), installSignalHandlers = true } = {}) {
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET is required. Copy .env.example to server/.env and set it before starting.')
  }

  const prisma = getPrismaClient()
  const server = createServer(createApp())
  const websocketHub = createWebSocketHub({ server })
  let shuttingDown = false

  async function shutdown(signal) {
    if (shuttingDown) return
    shuttingDown = true
    if (signal) console.log(`Received ${signal}; shutting down`)
    stopSimulator('demo')
    await websocketHub.close()
    await closeHttpServer(server)
    await disconnectPrisma()
  }

  try {
    await prisma.$connect()
    await startSimulator('demo')
    await listen(server, port)
    console.log(`Krikbuzz Live API listening on port ${port}`)
  } catch (error) {
    logSafeError('Server startup failed', error)
    stopSimulator('demo')
    await websocketHub.close()
    await closeHttpServer(server)
    await disconnectPrisma()
    throw error
  }

  if (installSignalHandlers) {
    process.once('SIGINT', () => {
      void shutdown('SIGINT').catch((error) => logSafeError('Server shutdown failed', error))
    })
    process.once('SIGTERM', () => {
      void shutdown('SIGTERM').catch((error) => logSafeError('Server shutdown failed', error))
    })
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
