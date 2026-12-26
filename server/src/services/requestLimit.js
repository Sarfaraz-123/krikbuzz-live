// A bounded sliding window shared by the Ask and authentication routes.
export function createRequestLimiter({ limit = 5, windowMs = 60_000, maxKeys = 2_000, now = Date.now } = {}) {
  const entries = new Map()
  return {
    consume(key) {
      const current = now()
      const normalizedKey = typeof key === 'string' && key ? key : 'unknown'
      const retained = (entries.get(normalizedKey) ?? []).filter((timestamp) => current - timestamp < windowMs)
      if (retained.length >= limit) {
        entries.set(normalizedKey, retained)
        return { allowed: false, retryAfterMs: Math.max(1, windowMs - (current - retained[0])) }
      }
      if (!entries.has(normalizedKey) && entries.size >= maxKeys) {
        const oldestKey = entries.keys().next().value
        if (oldestKey !== undefined) entries.delete(oldestKey)
      }
      retained.push(current)
      entries.set(normalizedKey, retained)
      return { allowed: true, retryAfterMs: 0 }
    },
  }
}
