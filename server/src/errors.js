import { logSafeError } from './logging.js'
import { logDiagnostic, safeErrorCategory } from './diagnostics.js'

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.details = details
  }
}

export const asyncHandler = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next)
}

export function errorHandler(error, req, res, _next) {
  // Express parser errors can contain the entire request body.
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' })
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' })
  if (error.type === 'charset.unsupported' || error.type === 'encoding.unsupported') {
    return res.status(415).json({ error: 'Unsupported request encoding' })
  }
  if (error instanceof HttpError) {
    const body = { error: error.message }
    if (error.details) body.details = error.details
    return res.status(error.status).json(body)
  }

  logSafeError('Unhandled API error', error)
  const meta = error?.meta && typeof error.meta === 'object' ? error.meta : {}
  const nestedDriver = meta.driverAdapterError && typeof meta.driverAdapterError === 'object' ? meta.driverAdapterError : {}
  const nestedCause = nestedDriver.cause && typeof nestedDriver.cause === 'object' ? nestedDriver.cause : {}
  const databaseCodeCandidate = [meta.code, meta.database_error_code, meta.db_error_code, nestedDriver.code, nestedCause.code, nestedCause.originalCode]
    .find((value) => typeof value === 'string' && /^[0-9A-Z]{5}$/.test(value))
  logDiagnostic({
    event: 'http.error',
    requestId: req?.diagnosticRequestId ?? null,
    method: req?.method ?? null,
    route: req ? `${req.baseUrl || ''}${req.route?.path || 'unmatched'}` : 'unknown',
    prismaCode: typeof error?.code === 'string' ? error.code : null,
    databaseCode: databaseCodeCandidate ?? null,
    databaseErrorShape: Object.keys(meta).sort().join(',').slice(0, 160),
    databasePosition: Number.isSafeInteger(Number(nestedCause.position)) ? Number(nestedCause.position) : null,
    errorCategory: safeErrorCategory(error),
  })
  return res.status(500).json({ error: 'Internal server error' })
}
