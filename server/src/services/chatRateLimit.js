import { performance } from 'node:perf_hooks'

export const CHAT_MESSAGE_LIMIT = 5
export const CHAT_RATE_WINDOW_MS = 10_000

export function createChatRateLimiter({
  limit = CHAT_MESSAGE_LIMIT,
  windowMs = CHAT_RATE_WINDOW_MS,
  clock = () => performance.now(),
} = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Chat rate limit must be a positive integer')
  if (!Number.isSafeInteger(windowMs) || windowMs < 1) throw new RangeError('Chat rate window must be a positive integer')
  if (typeof clock !== 'function') throw new TypeError('Chat rate limiter clock must be a function')

  const messagesByUser = new Map()
  let callsSinceCleanup = 0

  function consume(userId) {
    if (!Number.isSafeInteger(userId) || userId < 1) throw new TypeError('Chat rate limiting requires a valid user ID')
    const now = clock()
    const cutoff = now - windowMs
    const recent = (messagesByUser.get(userId) ?? []).filter((timestamp) => timestamp > cutoff)
    if (recent.length >= limit) {
      const retryAfterMs = Math.max(1, Math.ceil(windowMs - (now - recent[0])))
      messagesByUser.set(userId, recent)
      return { allowed: false, retryAfterMs }
    }

    recent.push(now)
    messagesByUser.set(userId, recent)
    callsSinceCleanup += 1
    if (messagesByUser.size > 1_000 && callsSinceCleanup >= 128) {
      callsSinceCleanup = 0
      for (const [id, timestamps] of messagesByUser) {
        if (!timestamps.some((timestamp) => timestamp > cutoff)) messagesByUser.delete(id)
      }
    }
    return { allowed: true, remaining: limit - recent.length }
  }

  return { consume }
}
