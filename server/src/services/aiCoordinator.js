import { aiService } from './aiService.js'

const PRIORITY = Object.freeze({ background: 0, normal: 1, interactive: 2 })
const DEFAULT_QUEUE_CAPACITY = 32
const MAX_QUEUE_CAPACITY = 256
const DEFAULT_QUEUE_WAIT_MS = 12_000
const MAX_QUEUE_WAIT_MS = 60_000

function boundedInt(value, fallback, max) {
  const parsed = Number.parseInt(value, 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback
}

export function createAiCoordinator({
  ai = aiService,
  env = process.env,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const capacity = boundedInt(env.AI_REQUEST_QUEUE_CAPACITY, DEFAULT_QUEUE_CAPACITY, MAX_QUEUE_CAPACITY)
  const waitMs = boundedInt(env.AI_REQUEST_QUEUE_WAIT_MS, DEFAULT_QUEUE_WAIT_MS, MAX_QUEUE_WAIT_MS)
  const pending = []
  let active = false
  let nextId = 1
  const stats = { submitted: 0, completed: 0, rejected: 0, preempted: 0 }

  function pump() {
    if (active || pending.length === 0) return
    pending.sort((left, right) => right.priority - left.priority || left.id - right.id)
    const job = pending.shift()
    clearTimer(job.timer)
    active = true
    Promise.resolve()
      .then(() => ai.generateText(job.request))
      .then((result) => job.resolve(result), () => job.resolve({ ok: false, reason: 'provider_error' }))
      .finally(() => {
        stats.completed += 1
        active = false
        pump()
      })
  }

  function rejectJob(job, reason) {
    const index = pending.indexOf(job)
    if (index >= 0) pending.splice(index, 1)
    clearTimer(job.timer)
    job.resolve({ ok: false, reason })
  }

  function generateText(request = {}) {
    const priorityName = Object.hasOwn(PRIORITY, request.priority) ? request.priority : 'normal'
    const priority = PRIORITY[priorityName]
    const { priority: _priority, ...serviceRequest } = request
    stats.submitted += 1

    if (pending.length >= capacity) {
      const lowest = pending.reduce((found, candidate) => !found || candidate.priority < found.priority ? candidate : found, null)
      if (priorityName === 'interactive' && lowest && lowest.priority < priority) {
        rejectJob(lowest, 'preempted_by_interactive')
        stats.preempted += 1
      } else {
        stats.rejected += 1
        return Promise.resolve({ ok: false, reason: 'queue_full' })
      }
    }

    return new Promise((resolve) => {
      const job = { id: nextId++, priority, request: serviceRequest, resolve, timer: null }
      job.timer = setTimer(() => {
        if (!pending.includes(job)) return
        rejectJob(job, 'queue_timeout')
        stats.rejected += 1
      }, waitMs)
      job.timer?.unref?.()
      pending.push(job)
      pump()
    })
  }

  return {
    generateText,
    getQueueSnapshot: () => ({ ...stats, queued: pending.length, active, capacity, waitMs }),
  }
}

export const aiCoordinator = createAiCoordinator()
