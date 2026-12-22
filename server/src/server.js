import 'dotenv/config'
import { createServer } from 'node:http'
import { createApp } from './app.js'
import { getPrismaClient, disconnectPrisma } from './db/client.js'
import { logSafeError } from './logging.js'
import { startSimulator, stopSimulator } from './simulator/runner.js'

const port = Number(process.env.PORT || 3000)
if (!process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET is required. Copy .env.example to server/.env and set it before starting.')
}

const app = createApp()
const server = createServer(app)

try {
  const prisma = getPrismaClient()
  await prisma.$connect()
  await startSimulator('demo')
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, resolve)
  })
  console.log(`Krikbuzz Live API listening on port ${port}`)
} catch (error) {
  logSafeError('Server startup failed', error)
  stopSimulator('demo')
  await disconnectPrisma()
  process.exitCode = 1
}

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`Received ${signal}; shutting down`)
  stopSimulator('demo')
  server.close(async () => {
    await disconnectPrisma()
    process.exit(0)
  })
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
