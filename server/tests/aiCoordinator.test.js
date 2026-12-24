import { describe, expect, it, vi } from 'vitest'
import { createAiCoordinator } from '../src/services/aiCoordinator.js'

function deferred() {
  let resolve
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise })
  return { promise, resolve }
}

describe('shared AI request coordinator', () => {
  it('runs interactive Q&A before queued live or background work', async () => {
    const first = deferred()
    const calls = []
    const ai = { generateText: vi.fn(async (request) => {
      calls.push(request.name)
      if (request.name === 'active-live') return first.promise
      return { ok: true, text: request.name }
    }) }
    const coordinator = createAiCoordinator({ ai, env: { AI_REQUEST_QUEUE_CAPACITY: '4', AI_REQUEST_QUEUE_WAIT_MS: '60000' } })
    const active = coordinator.generateText({ name: 'active-live', priority: 'normal' })
    const background = coordinator.generateText({ name: 'summary', priority: 'background' })
    const interactive = coordinator.generateText({ name: 'ask', priority: 'interactive' })
    await Promise.resolve()
    expect(calls).toEqual(['active-live'])
    first.resolve({ ok: true, text: 'live' })
    await Promise.all([active, background, interactive])
    expect(calls).toEqual(['active-live', 'ask', 'summary'])
    expect(coordinator.getQueueSnapshot()).toMatchObject({ queued: 0, active: false, completed: 3 })
  })

  it('bounds waiting work and lets interactive requests preempt queued background work', async () => {
    const first = deferred()
    const calls = []
    const ai = { generateText: vi.fn(async (request) => {
      calls.push(request.name)
      if (request.name === 'active') return first.promise
      return { ok: true, text: request.name }
    }) }
    const coordinator = createAiCoordinator({ ai, env: { AI_REQUEST_QUEUE_CAPACITY: '1', AI_REQUEST_QUEUE_WAIT_MS: '60000' } })
    const active = coordinator.generateText({ name: 'active', priority: 'normal' })
    const background = coordinator.generateText({ name: 'old-summary', priority: 'background' })
    const interactive = coordinator.generateText({ name: 'ask', priority: 'interactive' })
    await expect(background).resolves.toEqual({ ok: false, reason: 'preempted_by_interactive' })
    first.resolve({ ok: true, text: 'active' })
    await Promise.all([active, interactive])
    expect(calls).toEqual(['active', 'ask'])
    expect(coordinator.getQueueSnapshot()).toMatchObject({ queued: 0, preempted: 1 })
  })

  it('returns a bounded queue-full failure without calling a provider', async () => {
    const first = deferred()
    const ai = { generateText: vi.fn(() => first.promise) }
    const coordinator = createAiCoordinator({ ai, env: { AI_REQUEST_QUEUE_CAPACITY: '1' } })
    const active = coordinator.generateText({ priority: 'interactive' })
    const queued = coordinator.generateText({ priority: 'interactive' })
    await expect(coordinator.generateText({ priority: 'normal' })).resolves.toEqual({ ok: false, reason: 'queue_full' })
    first.resolve({ ok: true, text: 'ok' })
    await Promise.all([active, queued])
    expect(ai.generateText).toHaveBeenCalledTimes(2)
  })
})
