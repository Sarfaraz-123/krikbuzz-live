import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import { MatchConnection } from '../../client/src/lib/matchConnection.js'
import { startServer } from '../src/server.js'
import { startSimulator } from '../src/simulator/runner.js'
import { subscribeToBalls } from '../src/services/ballBus.js'
import { aiCoordinator } from '../src/services/aiCoordinator.js'
import { aiService } from '../src/services/aiService.js'
import { commentaryQueue } from '../src/services/commentaryQueue.js'
import { inningsSummaryService } from '../src/services/inningsSummary.js'

// Both phases run in dedicated processes, with no external provider keys.
export function assertFixture() {
  const url = new URL(process.env.DATABASE_URL)
  if (url.hostname !== '127.0.0.1' || !/^\/krikbuzz_day5_[a-f0-9]{16}$/.test(url.pathname) ||
      url.search !== '?sslmode=verify-full' || process.env.PORT !== '0' ||
      process.env.GROQ_API_KEY || process.env.OPENROUTER_API_KEY || process.env.GEMINI_API_KEY) {
    throw new Error('Use the isolated Day 5 launcher')
  }
}

// Two twos and ten wickets complete each innings in two overs at normal speed.
let delivered = 0
export function deliveryPicker() {
  const wicket = delivered++ % 12 >= 2
  return { isLegal: true, isWicket: wicket, batRuns: wicket ? 0 : 2, extras: 0 }
}

async function prime() {
  assertFixture()
  const { promise, resolve, reject } = Promise.withResolvers()
  const unsubscribe = subscribeToBalls((ball) => { if (ball.seq === 12) resolve() })
  const timeout = setTimeout(() => reject(new Error('Fixture timed out')), 40_000)
  const noop = async () => {}
  const disabled = { start: noop, stop: noop }
  let app, client
  const seen = []
  try {
    app = await startServer({
      host: '127.0.0.1', installSignalHandlers: false,
      simulatorStarter: (id) => startSimulator(id, { deliveryPicker, enqueueCommentary: noop, enqueueSummary: noop }),
      commentaryPersistenceService: disabled, inningsSummaryWorker: disabled,
    })
    client = new MatchConnection({
      matchId: 'demo', url: 'ws://127.0.0.1:' + app.server.address().port + '/ws', WebSocketImpl: WebSocket,
      onBall: (ball) => seen.push(ball.seq),
      onError: reject,
      onMessage(frame) { if (frame.type === 'ball' && frame.seq === 10) client.stop() },
    }).start()
    await promise
    assert.equal(client.cursor, 10)
    assert.deepEqual(seen, Array.from({ length: 10 }, (_, i) => i + 1))
  } finally {
    client?.stop()
    clearTimeout(timeout)
    unsubscribe()
    await app?.shutdown()
  }
}

if (process.argv[2] === 'prime') {
  prime().catch((error) => {
    console.error('Fixture failed', error.name, error.code ?? '')
    process.exitCode = 1
  })
}

export async function prepareWorkload(app, db) {
  assertFixture()
  const port = app.server.address().port
  const endpoint = '/matches/demo'
  const stats = { http: 0, reads: 0, asks: 0, predictions: 0, chats: 0, delayedCalls: 0, ballsDuringAI: 0,
    ballsDuringAsk: 0, syncs: 0, replayed: [], highWater: { heapMiB: 0, rssMiB: 0, ai: 0, commentary: 0, summaries: 0 } }
  const jobs = new Set()
  let failure, asking = 0
  let measuring = false
  const track = (task) => {
    const job = task.catch((error) => { failure ??= error }).finally(() => jobs.delete(job))
    jobs.add(job)
  }
  async function request(path, token, body, method = body ? 'POST' : 'GET') {
    const response = await fetch('http://127.0.0.1:' + port + '/api' + path, {
      method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(method + ' ' + path + ' returned ' + response.status)
    if (measuring) {
      stats.http++
      if (method === 'GET') stats.reads++
    }
    return response.json()
  }

  const initial = await request(endpoint)
  assert.equal(initial.lastSeq, 12)
  assert.deepEqual(initial.innings.map((i) => [i.number, i.runs, i.wickets, i.legalBalls]).sort(),
    [[1, 4, 10, 12], [2, 0, 0, 0]])
  assert.equal(await db.ball.count({ where: { commentarySource: null } }), 12)
  assert.equal(await db.inningsSummary.count(), 0)
  const { token: fan } = await request('/auth/signup', null, {
    email: 'day5@example.test', name: 'Test fan', password: randomBytes(20).toString('hex'),
  })
  const { token: admin } = await request('/auth/login', null, {
    email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD,
  })
  measuring = true

  // Keep the real queues, prioritization, fallback and persistence. Only the
  // provider boundary is stubbed, with each failure slower than one tick.
  aiService.generateText = async () => {
    stats.delayedCalls++
    await wait(2_400)
    return { ok: false, reason: 'timeout' }
  }

  async function interact(ball) {
    const prediction = request(endpoint + '/predictions', fan, { innings: ball.innings, over: 2, bucket: '0-5' })
    const chat = async () => {
      const { message } = await request(endpoint + '/chat', fan, { text: 'Great over ' + ball.seq })
      assert.equal(message.moderationStatus, 'pending')
      const { messages } = await request(endpoint + '/chat')
      assert(!messages.some((m) => m.id === message.id))
      const result = await request(endpoint + '/chat/' + message.id + '/moderation', admin, { action: 'approve' }, 'PATCH')
      assert.equal(result.message.moderationStatus, 'approved')
      stats.chats++
    }
    const ask = async () => {
      asking++
      try {
        const { answer } = await request(endpoint + '/ask', null, { question: 'What is the current score?' })
        assert.match(answer, /\d+\/\d+/)
        stats.asks++
      } finally { asking-- }
    }
    await Promise.all([prediction, chat(), ask()])
    stats.predictions++
  }

  const received = []
  const client = new MatchConnection({
    matchId: 'demo', since: 10, url: 'ws://127.0.0.1:' + port + '/ws', WebSocketImpl: WebSocket,
    onError(error) { failure ??= error },
    onBall(ball, { isReplay }) {
      received.push(ball.seq)
      if (isReplay) stats.replayed.push(ball.seq)
    },
    onMessage(frame) {
      if (frame.type === 'sync_complete') stats.syncs++
      if (frame.type !== 'ball') return
      if (frame.seq === 22 || frame.seq === 34) client.stop()
      // Normal closure (1000) intentionally stops automatic reconnects.
      if (frame.seq === 16) client.socket.terminate()
    },
  })
  let readsPending = false
  async function reads() {
    if (readsPending) return
    readsPending = true
    try {
      await Promise.all(['/matches', endpoint, endpoint + '/scorecard', endpoint + '/balls?since=10',
        endpoint + '/leaderboard', endpoint + '/predictions', endpoint + '/chat']
        .map((path) => request(path, fan)))
    } finally { readsPending = false }
  }
  function sample() {
    const { heapUsed, rss } = process.memoryUsage()
    const queue = commentaryQueue.getStats()
    const summary = inningsSummaryService.getStats()
    const snapshot = {
      heapMiB: Math.round(heapUsed / 1048576), rssMiB: Math.round(rss / 1048576),
      ai: aiCoordinator.getQueueSnapshot().queued, commentary: queue.queued + queue.inFlight,
      summaries: summary.queued + summary.active,
    }
    for (const key of Object.keys(snapshot)) stats.highWater[key] = Math.max(stats.highWater[key], snapshot[key])
    return snapshot
  }
  global.gc?.()
  stats.start = sample()
  const timer = setInterval(() => { sample(); track(reads()) }, 1000)
  const unsubscribe = subscribeToBalls((ball) => {
    if (aiCoordinator.getQueueSnapshot().active) stats.ballsDuringAI++
    if (asking) stats.ballsDuringAsk++
    if ([13, 25, 37].includes(ball.seq)) client.start()
    if (ball.legalBalls === 1 && ball.seq <= 37) track(interact(ball))
  })
  function stop() {
    clearInterval(timer)
    unsubscribe()
    client.stop()
  }
  async function finish(head, observers) {
    await Promise.all(jobs)
    if (failure) throw failure
    assert.deepEqual(received, Array.from({ length: head - 10 }, (_, i) => i + 11))
    assert.deepEqual(stats.replayed, [11, 12, 13, 23, 24, 25, 35, 36, 37])
    assert.equal(stats.syncs, 4)
    assert.equal(client.retryTimer, null)
    assert(stats.ballsDuringAI > 0 && stats.ballsDuringAsk > 0)
    assert.equal(stats.asks, 3)
    assert.equal(stats.chats, 3)
    assert.equal(stats.predictions, 3)
    measuring = false
    const { predictions } = await request(endpoint + '/predictions', fan)
    assert.equal(predictions.length, 3)
    assert(predictions.every((p) => p.status === 'settled' && p.points === 10))
    assert.equal((await request(endpoint + '/leaderboard')).leaderboard[0].points, 30)
    assert.equal((await request(endpoint + '/chat')).messages.length, 3)
    assert.equal(await db.ball.count({ where: { commentarySource: null } }), 0)
    stats.recoveredLines = await db.ball.count({ where: { commentaryFallbackReason: 'restart_recovery' } })
    stats.recoveredSummaries = await db.inningsSummary.count({ where: { fallbackReason: 'restart_recovery' } })
    stats.summaryCount = await db.inningsSummary.count()
    assert.equal(stats.recoveredLines, 12)
    assert.equal(stats.recoveredSummaries, 1)
    const completed = Math.floor(head / 12)
    assert(completed >= 4, 'Expected two cycle transitions')
    assert.equal(stats.summaryCount, completed)
    const expectedSummaries = Array.from({ length: completed }, (_, i) => [Math.floor(i / 2) + 1, i % 2 + 1])
    assert.equal(await db.ball.count(), head)
    const sequences = Array.from({ length: head }, (_, i) => i + 1)
    for (const { controls } of observers) {
      assert.deepEqual(controls.points, [10, 20, 30])
      assert.deepEqual(controls.chats, ['approved', 'approved', 'approved'])
      assert.deepEqual(controls.commentary.sort((a, b) => a - b), sequences)
      assert.deepEqual(controls.summaries.sort(), expectedSummaries)
    }
    stats.controlStreamsVerified = observers.length
    stats.ai = aiCoordinator.getQueueSnapshot()
    stats.end = sample()
    return stats
  }
  return { stop, finish }
}
