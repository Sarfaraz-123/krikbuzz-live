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
      console.error('Ball listener failed', error)
    }
  }
}
