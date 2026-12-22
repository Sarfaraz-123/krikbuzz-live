import { logSafeError } from './logging.js'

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

export function errorHandler(error, _req, res, _next) {
  if (error instanceof HttpError) {
    const body = { error: error.message }
    if (error.details) body.details = error.details
    return res.status(error.status).json(body)
  }

  logSafeError('Unhandled API error', error)
  return res.status(500).json({ error: 'Internal server error' })
}
