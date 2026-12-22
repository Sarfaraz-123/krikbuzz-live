import { logSafeError } from '../logging.js'

const listeners = new Set()

export function subscribeToBalls(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function publishBall(ball) {
  for (const listener of listeners) {
    try {
      listener(ball)
    } catch (error) {
      logSafeError('Ball listener failed', error)
    }
  }
}
