import express from 'express'
import cors from 'cors'
import { getPrismaClient } from './db/client.js'
import { errorHandler, HttpError } from './errors.js'
import { diagnosticsMiddleware } from './diagnostics.js'
import { createAuthRouter } from './routes/auth.js'
import { createMatchRouter } from './routes/matches.js'
import { browserOrigins, permitsOrigin } from './middleware/origins.js'

export function createApp({ isReady = () => true, prismaProvider = getPrismaClient, simulatorStarter, matchEventPublisher, chatRateLimiter, chatModerator, matchAsker, askRateLimiter } = {}) {
  const app = express()
  app.disable('x-powered-by')
  if (process.env.TRUST_PROXY === 'loopback') app.set('trust proxy', 'loopback')
  else if (process.env.TRUST_PROXY && process.env.TRUST_PROXY !== 'false') {
    throw new Error('TRUST_PROXY must be loopback or false')
  }
  const origins = browserOrigins()
  if (origins) {
    app.use((req, res, next) => {
      res.vary('Origin')
      if (!permitsOrigin(origins, req.headers.origin)) return res.status(403).json({ error: 'Origin not allowed' })
      next()
    })
  }
  app.use(cors({ origin: origins ? true : '*', exposedHeaders: ['Retry-After'] }))
  app.use(express.json({ limit: '32kb' }))
  app.use(diagnosticsMiddleware)

  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }))
  app.get('/api/ready', (_req, res) => {
    res.set('Cache-Control', 'no-store')
    return isReady() ? res.json({ status: 'ready' }) : res.status(503).json({ status: 'starting' })
  })
  app.use((_req, res, next) => isReady() ? next() : res.status(503).json({ error: 'Service starting' }))
  app.use('/api/auth', createAuthRouter(prismaProvider))
  app.use('/api/matches', createMatchRouter({ prismaProvider, simulatorStarter, matchEventPublisher, chatRateLimiter, chatModerator, matchAsker, askRateLimiter }))
  app.use((_req, _res, next) => next(Object.assign(new Error('Not found'), { status: 404 })))
  app.use((error, req, res, next) => {
    if (error.status === 404 && !(error instanceof HttpError)) return res.status(404).json({ error: 'Not found' })
    return errorHandler(error, req, res, next)
  })

  return app
}
