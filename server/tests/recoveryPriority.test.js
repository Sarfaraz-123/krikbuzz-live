import { afterEach, describe, expect, it, vi } from 'vitest'

const clock = vi.hoisted(() => ({ now: 0, waiting: 0 }))
vi.mock('../src/diagnostics.js', () => ({
  monotonicNow: () => clock.now,
  readPoolStats: () => ({ waiting: clock.waiting }),
}))
import { scoringFinished, scoringStarted, waitForRecoverySlot } from '../src/services/recoveryPriority.js'

afterEach(() => {
  clock.waiting = 0
  clock.now += 10_000
})

describe('shared background recovery priority', () => {
  it('yields to a busy simulator and waiting database requests, then spaces out batches', async () => {
    scoringStarted('demo')
    const pause = vi.fn(async (ms) => {
      clock.now += ms
      if (clock.now === 200) {
        scoringFinished('demo', false)
        clock.waiting = 1
      }
      if (clock.now === 500) clock.waiting = 0
    })
    await expect(waitForRecoverySlot(() => false, pause)).resolves.toBe(true)
    expect(clock.now).toBe(500)
    await expect(waitForRecoverySlot(() => false, pause)).resolves.toBe(true)
    expect(clock.now).toBe(1_500)
  })

  it('backs off after a scoring failure and allows shutdown while waiting', async () => {
    scoringStarted('demo')
    scoringFinished('demo', true)
    const start = clock.now
    const pause = async (ms) => { clock.now += ms }
    await expect(waitForRecoverySlot(() => clock.now > start, pause)).resolves.toBe(false)
    await expect(waitForRecoverySlot(() => false, pause)).resolves.toBe(true)
    expect(clock.now - start).toBe(2_000)
  })
})
