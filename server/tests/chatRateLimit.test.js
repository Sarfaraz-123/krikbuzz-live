import { describe, expect, it } from 'vitest'
import { CHAT_MESSAGE_LIMIT, CHAT_RATE_WINDOW_MS, createChatRateLimiter } from '../src/services/chatRateLimit.js'

describe('per-user chat rate limiter', () => {
  it('allows five messages in ten seconds and returns the exact retry interval on the sixth', () => {
    let now = 100
    const limiter = createChatRateLimiter({ clock: () => now })
    expect(CHAT_MESSAGE_LIMIT).toBe(5)
    expect(CHAT_RATE_WINDOW_MS).toBe(10_000)
    for (let index = 0; index < 5; index += 1) expect(limiter.consume(17).allowed).toBe(true)
    expect(limiter.consume(17)).toEqual({ allowed: false, retryAfterMs: 10_000 })
    now += 10_000
    expect(limiter.consume(17)).toMatchObject({ allowed: true, remaining: 4 })
  })

  it('keeps users independent and rejects invalid user IDs', () => {
    const limiter = createChatRateLimiter({ limit: 1, clock: () => 1 })
    expect(limiter.consume(17).allowed).toBe(true)
    expect(limiter.consume(18).allowed).toBe(true)
    expect(limiter.consume(17).allowed).toBe(false)
    expect(() => limiter.consume(0)).toThrow('valid user ID')
  })
})
