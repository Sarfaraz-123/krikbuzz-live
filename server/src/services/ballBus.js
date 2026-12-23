import { logSafeError } from '../logging.js'

const listeners = new Set()
const matchEventListeners = new Set()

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

export function subscribeToMatchEvents(listener) {
  matchEventListeners.add(listener)
  return () => matchEventListeners.delete(listener)
}

export function publishMatchEvent(event) {
  if (!event || typeof event.matchId !== 'string' || typeof event.type !== 'string') return
  for (const listener of matchEventListeners) {
    try {
      listener(event)
    } catch (error) {
      logSafeError('Match event listener failed', error)
    }
  }
}
