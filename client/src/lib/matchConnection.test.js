import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMatchConnection } from './matchConnection.js'

class FakeSocket {
  static instances = []

  constructor(url) {
    this.url = url
    this.readyState = 0
    this.listeners = new Map()
    this.closeDetails = null
    FakeSocket.instances.push(this)
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set()
    listeners.add(listener)
    this.listeners.set(type, listeners)
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type, event = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }

  open() {
    this.readyState = 1
    this.emit('open')
  }

  message(frame) {
    this.emit('message', { data: typeof frame === 'string' ? frame : JSON.stringify(frame) })
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return
    this.readyState = 2
    this.closeDetails = { code, reason }
    this.readyState = 3
    this.emit('close', this.closeDetails)
  }
}

function createTimers(random = () => 0.5) {
  let now = 0
  let nextId = 1
  const tasks = new Map()
  const delays = []
  return {
    random,
    tasks,
    delays,
    setTimeout(callback, delay) {
      const id = nextId++
      delays.push(delay)
      tasks.set(id, { at: now + delay, callback })
      return id
    },
    clearTimeout(id) { tasks.delete(id) },
    advance(ms) {
      const end = now + ms
      while (true) {
        const next = [...tasks.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (!next || next[1].at > end) break
        now = next[1].at
        tasks.delete(next[0])
        next[1].callback()
      }
      now = end
    },
  }
}

function flushMessages() {
  return Promise.resolve().then(() => Promise.resolve()).then(() => Promise.resolve()).then(() => Promise.resolve())
}

function subscribed(matchId, since, headSeq = since) {
  return { type: 'subscribed', matchId, since, headSeq, replay: 'in_progress' }
}

function ball(matchId, seq, cycle = 1, innings = 1) {
  return { type: 'ball', matchId, seq, cycle, innings, over: 1, ball: seq, runs: 1, isLegal: true, isWicket: false }
}

function inningsSummary(cycle = 1, innings = 1) {
  return {
    type: 'innings_summary', matchId: 'demo', cycle, innings,
    highlights: ['India finished on 10/1.', 'Asha Batter made 8 runs.', 'The innings included one four.'],
    source: 'fallback', fallbackReason: 'provider_unavailable', generatedAt: new Date(1_700_000_000_000).toISOString(),
  }
}

function commentary(seq) {
  return {
    type: 'commentary_update', matchId: 'demo', seq, cycle: 1, innings: 1, over: 1, ball: seq,
    commentary: { text: 'A single.', source: 'ai', fallbackReason: null, generatedAt: new Date(1_700_000_000_000).toISOString() },
  }
}

function chatMessage(id) {
  return {
    type: 'chat_message', matchId: 'demo',
    message: { id, matchId: 'demo', text: 'Good shot.', moderationStatus: 'approved', createdAt: new Date(1_700_000_000_000).toISOString(), user: { id: 8, name: 'Fan' } },
  }
}

function connection(options = {}) {
  const timers = options.timers ?? createTimers()
  const value = createMatchConnection({
    matchId: options.matchId ?? 'demo',
    since: options.since ?? 0,
    commentarySince: options.commentarySince ?? 0,
    urlFactory: (matchId, since, commentarySince) => `ws://localhost:3000/ws?matchId=${matchId}&since=${since}&commentarySince=${commentarySince}`,
    WebSocketImpl: FakeSocket,
    timers,
    onBall: options.onBall,
    onMessage: options.onMessage,
    onError: options.onError,
    onStateChange: options.onStateChange,
    baseDelayMs: options.baseDelayMs,
    maxRetries: options.maxRetries,
  })
  value.start()
  const socket = FakeSocket.instances.at(-1)
  socket.open()
  return { value, socket, timers }
}

beforeEach(() => { FakeSocket.instances = [] })

describe('sequence-aware browser match connection', () => {
  it('uses the requested match cursor and moves through connecting, synchronizing, and connected', async () => {
    const states = []
    const { value, socket } = connection({ since: 12, onStateChange: (state) => states.push(state.state) })
    expect(socket.url).toBe('ws://localhost:3000/ws?matchId=demo&since=12&commentarySince=0')
    expect(value.snapshot()).toMatchObject({ matchId: 'demo', cursor: 12, state: 'connecting' })

    socket.message(subscribed('demo', 12, 14))
    await flushMessages()
    expect(value.snapshot().state).toBe('synchronizing')
    socket.message(ball('demo', 13))
    socket.message(ball('demo', 14))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 14 })
    await flushMessages()

    expect(value.snapshot()).toMatchObject({ cursor: 14, state: 'connected' })
    expect(states).toEqual(['connecting', 'synchronizing', 'connected'])
  })

  it('tracks a match-wide cursor through innings and simulator-cycle transitions', async () => {
    const applied = []
    const { value, socket } = connection({ since: 8, onBall: (event) => applied.push([event.seq, event.cycle, event.innings]) })
    socket.message(subscribed('demo', 8, 10))
    socket.message(ball('demo', 9, 1, 2))
    socket.message(ball('demo', 10, 2, 1))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 10 })
    await flushMessages()

    expect(applied).toEqual([[9, 1, 2], [10, 2, 1]])
    expect(value.snapshot().cursor).toBe(10)
  })

  it('marks only post-boundary deliveries as live rather than replayed', async () => {
    const applied = []
    const { value, socket } = connection({ since: 0, onBall: (_event, deliveryInfo) => applied.push(deliveryInfo) })
    socket.message(subscribed('demo', 0, 1))
    socket.message(ball('demo', 1))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 1 })
    await value.messageQueue
    socket.message(ball('demo', 2))
    await value.messageQueue

    expect(applied).toEqual([
      { isReplay: true, headSeq: 1 },
      { isReplay: false, headSeq: 1 },
    ])
    value.stop()
  })

  it('suppresses duplicate and stale delivery events', async () => {
    const applied = []
    const { value, socket } = connection({ since: 4, onBall: (event) => applied.push(event.seq) })
    socket.message(subscribed('demo', 4, 5))
    socket.message(ball('demo', 5))
    socket.message(ball('demo', 5))
    socket.message(ball('demo', 3))
    await flushMessages()

    expect(applied).toEqual([5])
    expect(value.snapshot().cursor).toBe(5)
  })

  it('reconnects on a gap from the unchanged cursor with bounded jittered backoff', async () => {
    const { value, socket, timers } = connection({ since: 5, baseDelayMs: 500 })
    socket.message(subscribed('demo', 5, 5))
    await flushMessages()
    socket.message(ball('demo', 7))
    await flushMessages()

    expect(socket.closeDetails).toMatchObject({ code: 4001, reason: 'sequence_gap' })
    expect(value.snapshot()).toMatchObject({ cursor: 5, state: 'reconnecting' })
    timers.advance(249)
    expect(FakeSocket.instances).toHaveLength(1)
    timers.advance(1)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(FakeSocket.instances[1].url).toContain('since=5')
  })

  it('does not advance the cursor when applying a ball fails', async () => {
    const applyError = new Error('state update failed')
    const { value, socket, timers } = connection({ since: 2, onBall: () => { throw applyError } })
    socket.message(subscribed('demo', 2, 3))
    socket.message(ball('demo', 3))
    await flushMessages()

    expect(value.snapshot().cursor).toBe(2)
    expect(value.snapshot().state).toBe('reconnecting')
    expect(timers.tasks.size).toBe(1)
  })

  it('does not silently advance to sync_complete.lastSeq when replay balls are missing', async () => {
    const { value, socket, timers } = connection({ since: 5, onError: vi.fn() })
    socket.message(subscribed('demo', 5, 8))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 8 })
    await flushMessages()

    expect(value.snapshot().cursor).toBe(5)
    expect(value.snapshot().state).toBe('reconnecting')
    expect(timers.tasks.size).toBe(1)
  })

  it('forwards leaderboard updates without advancing the delivery cursor or reconnecting', async () => {
    const receivedFrames = []
    const { value, socket } = connection({ since: 4, onMessage: (frame) => receivedFrames.push(frame) })
    socket.message(subscribed('demo', 4, 4))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 4 })
    await flushMessages()
    const update = {
      type: 'leaderboard_update', matchId: 'demo', lastSeq: 9,
      leaderboard: [{ rank: 1, user: { id: 7, name: 'Fan' }, points: 10, predictions: 1 }],
    }

    socket.message(update)
    await flushMessages()

    expect(receivedFrames.at(-1)).toEqual(update)
    expect(value.snapshot()).toMatchObject({ cursor: 4, state: 'connected' })
    expect(FakeSocket.instances).toHaveLength(1)
    value.stop()
  })

  it('forwards delayed commentary independently of the ball cursor and reconnect URL', async () => {
    const receivedFrames = []
    const { value, socket } = connection({ since: 4, commentarySince: () => 2, onMessage: (frame) => receivedFrames.push(frame) })
    expect(socket.url).toContain('commentarySince=2')
    socket.message(subscribed('demo', 4, 4))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 4 })
    await flushMessages()
    const update = {
      type: 'commentary_update', matchId: 'demo', seq: 3, cycle: 1, innings: 1, over: 1, ball: 3,
      commentary: { text: 'A single.', source: 'ai', fallbackReason: null, generatedAt: new Date(1_700_000_000_000).toISOString() },
    }
    socket.message(update)
    await flushMessages()

    expect(receivedFrames.at(-1)).toEqual(update)
    expect(value.snapshot()).toMatchObject({ cursor: 4, state: 'connected' })
    expect(FakeSocket.instances).toHaveLength(1)
    value.stop()
  })

  it('accepts replayed innings summaries and interleaved commentary and chat without changing ball ordering', async () => {
    const applied = []
    const received = []
    const { value, socket, timers } = connection({ since: 4, onBall: (delivery) => applied.push(delivery.seq), onMessage: (frame) => received.push(frame) })
    socket.message(subscribed('demo', 4, 6))
    socket.message(ball('demo', 5))
    socket.message(inningsSummary(2, 1))
    socket.message(commentary(5))
    socket.message(chatMessage(22))
    socket.message(ball('demo', 6))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 6 })
    await value.messageQueue

    expect(applied).toEqual([5, 6])
    expect(received.map((frame) => frame.type)).toEqual([
      'subscribed', 'ball', 'innings_summary', 'commentary_update', 'chat_message', 'ball', 'sync_complete',
    ])
    expect(value.snapshot()).toMatchObject({ cursor: 6, state: 'connected' })
    expect(timers.tasks.size).toBe(0)
    expect(FakeSocket.instances).toHaveLength(1)
    value.stop()
  })

  it('keeps the connection stable across a summary replay after reconnect and resumes from the last ball cursor', async () => {
    const applied = []
    const received = []
    const { value, socket, timers } = connection({ onBall: (delivery) => applied.push(delivery.seq), onMessage: (frame) => received.push(frame) })
    const summary = inningsSummary(3, 2)
    socket.message(subscribed('demo', 0, 0))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 0 })
    socket.message(summary)
    await value.messageQueue
    expect(value.snapshot()).toMatchObject({ cursor: 0, state: 'connected' })

    socket.close(1006, 'network lost')
    expect(value.snapshot().state).toBe('reconnecting')
    timers.advance(timers.delays.at(-1))
    const reconnect = FakeSocket.instances.at(-1)
    reconnect.open()
    expect(reconnect.url).toContain('since=0')
    reconnect.message(subscribed('demo', 0, 2))
    reconnect.message(ball('demo', 1))
    reconnect.message(summary)
    reconnect.message(commentary(1))
    reconnect.message(chatMessage(23))
    reconnect.message(ball('demo', 2))
    reconnect.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 2 })
    await value.messageQueue

    expect(applied).toEqual([1, 2])
    expect(received.filter((frame) => frame.type === 'innings_summary')).toHaveLength(2)
    expect(received.filter((frame) => frame.type === 'commentary_update')).toHaveLength(1)
    expect(received.filter((frame) => frame.type === 'chat_message')).toHaveLength(1)
    expect(value.snapshot()).toMatchObject({ cursor: 2, state: 'connected' })
    expect(timers.tasks.size).toBe(0)
    expect(FakeSocket.instances).toHaveLength(2)
    value.stop()
  })

  it('forwards summary replay errors without reconnecting and ignores explicitly non-critical unknown frames', async () => {
    const received = []
    const errors = []
    const { value, socket, timers } = connection({ onMessage: (frame) => received.push(frame), onError: (error) => errors.push(error) })
    socket.message(subscribed('demo', 0, 0))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 0 })
    socket.message({ type: 'innings_summary_sync_error', matchId: 'demo', message: 'Stored summaries could not be recovered.' })
    socket.message({ type: 'future_extension', critical: false, payload: { ignored: true } })
    await value.messageQueue

    expect(received.map((frame) => frame.type)).toContain('innings_summary_sync_error')
    expect(received.map((frame) => frame.type)).not.toContain('future_extension')
    expect(errors).toEqual([])
    expect(value.snapshot()).toMatchObject({ cursor: 0, state: 'connected' })
    expect(timers.tasks.size).toBe(0)
    value.stop()
  })

  it('keeps an unknown unmarked frame as a protocol error and requests recovery', async () => {
    const errors = []
    const { value, socket, timers } = connection({ onError: (error) => errors.push(error) })
    socket.message(subscribed('demo', 0, 0))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 0 })
    await value.messageQueue
    socket.message({ type: 'future_required_frame' })
    await value.messageQueue

    expect(errors.at(-1)?.message).toBe('Unsupported WebSocket frame type: future_required_frame')
    expect(value.snapshot()).toMatchObject({ cursor: 0, state: 'reconnecting' })
    expect(timers.tasks.size).toBe(1)
    value.stop()
  })

  it('forwards match chat events independently of the global ball sequence', async () => {
    const receivedFrames = []
    const { value, socket } = connection({ since: 14, onMessage: (frame) => receivedFrames.push(frame) })
    socket.message(subscribed('demo', 14, 14))
    socket.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 14 })
    await flushMessages()
    const chat = {
      type: 'chat_message', matchId: 'demo',
      message: { id: 51, matchId: 'demo', text: 'Nice shot!', moderationStatus: 'approved', createdAt: new Date().toISOString(), user: { id: 7, name: 'Fan' } },
    }
    socket.message(chat)
    await flushMessages()

    socket.message({ ...chat, message: { ...chat.message, moderationStatus: 'pending' } })
    await flushMessages()

    expect(receivedFrames.at(-1)).toEqual(chat)
    expect(receivedFrames.filter((frame) => frame.type === 'chat_message')).toHaveLength(1)
    expect(value.snapshot()).toMatchObject({ cursor: 14, state: 'connected' })
    expect(FakeSocket.instances).toHaveLength(1)
    value.stop()
  })

  it('stops retrying permanent server errors and allows an explicit cursor reset', async () => {
    const { value, socket, timers } = connection({ since: 9 })
    socket.message({ type: 'error', code: 'invalid_cursor', message: 'Invalid cursor' })
    await flushMessages()

    expect(value.snapshot()).toMatchObject({ cursor: 9, state: 'disconnected' })
    expect(timers.tasks.size).toBe(0)
    expect(value.resetCursor(0).cursor).toBe(0)
    value.start()
    expect(FakeSocket.instances.at(-1).url).toContain('since=0')
  })

  it('bounds repeated transient retries and clears a pending reconnect on stop', () => {
    const { value, socket, timers } = connection({ maxRetries: 1, baseDelayMs: 500 })
    socket.close(1006, 'network lost')
    expect(value.snapshot().state).toBe('reconnecting')
    expect(timers.tasks.size).toBe(1)
    value.stop()
    expect(value.snapshot().state).toBe('disconnected')
    expect(timers.tasks.size).toBe(0)
  })

  it('caps exponential delay and stops after the configured retry count', () => {
    const { value, timers } = connection({ baseDelayMs: 20_000, maxRetries: 3 })
    for (let index = 0; index < 3; index += 1) {
      FakeSocket.instances.at(-1).close(1006, 'network lost')
      timers.advance(timers.delays.at(-1))
    }
    FakeSocket.instances.at(-1).close(1006, 'network lost')

    expect(timers.delays).toEqual([10_000, 15_000, 15_000])
    expect(value.snapshot().state).toBe('disconnected')
    expect(timers.tasks.size).toBe(0)
  })

  it('isolates cursors for different matches', async () => {
    const first = connection({ matchId: 'demo', since: 2 })
    const second = connection({ matchId: 'demo-classic', since: 10 })
    first.socket.message(subscribed('demo', 2, 3))
    first.socket.message(ball('demo', 3))
    await flushMessages()

    expect(first.value.snapshot().cursor).toBe(3)
    expect(second.value.snapshot().cursor).toBe(10)
    expect(second.socket.url).toContain('matchId=demo-classic&since=10')
    first.value.stop()
    second.value.stop()
  })

  it('waits for an asynchronous consumer before updating the cursor', async () => {
    let resolveApply
    const applied = new Promise((resolve) => { resolveApply = resolve })
    const { value, socket } = connection({ since: 0, onBall: () => applied })
    socket.message(subscribed('demo', 0, 1))
    socket.message(ball('demo', 1))
    await flushMessages()
    expect(value.snapshot().cursor).toBe(0)

    resolveApply()
    await flushMessages()
    expect(value.snapshot().cursor).toBe(1)
  })

  it('preserves an applied async ball across reconnect and ignores its replay duplicate', async () => {
    let resolveApply
    const apply = new Promise((resolve) => { resolveApply = resolve })
    const applied = []
    const { value, socket, timers } = connection({ onBall: (event) => { applied.push(event.seq); return apply } })
    socket.message(subscribed('demo', 0, 1))
    socket.message(ball('demo', 1))
    await flushMessages()
    expect(value.snapshot().cursor).toBe(0)

    socket.close(1006, 'network lost')
    timers.advance(timers.delays.at(-1))
    const reconnect = FakeSocket.instances.at(-1)
    reconnect.open()
    reconnect.message(subscribed('demo', 0, 1))
    reconnect.message(ball('demo', 1))
    reconnect.message({ type: 'sync_complete', matchId: 'demo', lastSeq: 1 })
    resolveApply()
    await value.messageQueue

    expect(applied).toEqual([1])
    expect(value.snapshot()).toMatchObject({ cursor: 1, state: 'connected' })
  })

  it('ignores an async completion from an intentionally stopped lifecycle', async () => {
    let resolveApply
    const apply = new Promise((resolve) => { resolveApply = resolve })
    const { value, socket } = connection({ onBall: () => apply })
    socket.message(subscribed('demo', 0, 1))
    socket.message(ball('demo', 1))
    await flushMessages()
    value.stop()
    resolveApply()
    await value.messageQueue
    expect(value.snapshot()).toMatchObject({ cursor: 0, state: 'disconnected' })
  })

  it('ignores callbacks after the connection is stopped and removes its handlers', async () => {
    const { value, socket } = connection()
    value.stop()
    socket.message(ball('demo', 1))
    await flushMessages()
    expect(value.snapshot().cursor).toBe(0)
    expect(socket.listeners.get('message')?.size ?? 0).toBe(0)
  })

  it('ignores late frames from a previous socket after reconnecting', async () => {
    const { value, socket: staleSocket, timers } = connection({ since: 3 })
    staleSocket.close(1006, 'network lost')
    timers.advance(timers.delays.at(-1))
    const nextSocket = FakeSocket.instances.at(-1)
    staleSocket.message(ball('demo', 4))
    await flushMessages()
    expect(value.snapshot().cursor).toBe(3)

    nextSocket.open()
    nextSocket.message(subscribed('demo', 3, 4))
    nextSocket.message(ball('demo', 4))
    await flushMessages()
    expect(value.snapshot().cursor).toBe(4)
  })
})

