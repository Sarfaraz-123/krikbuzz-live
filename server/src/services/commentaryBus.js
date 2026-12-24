const listeners = new Set()

export function subscribeToCommentary(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function publishCommentary(event) {
  if (!event || event.type !== 'commentary' || typeof event.matchId !== 'string' || !Number.isSafeInteger(event.seq)) return
  for (const listener of listeners) {
    try { listener(event) } catch { /* A downstream consumer must not affect commentary generation. */ }
  }
}
