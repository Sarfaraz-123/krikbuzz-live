import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { performance } from 'node:perf_hooks'
import request from 'supertest'
import WebSocket from 'ws'
import { createApp } from '../src/app.js'
import { publishBall, publishMatchEvent } from '../src/services/ballBus.js'
import { publishCommentary } from '../src/services/commentaryBus.js'
import { serializeBallEvent } from '../src/services/ballEvent.js'
import { createWebSocketHub } from '../src/services/websocketHub.js'

const harnesses = []
const messageState = new WeakMap()

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function startMessageQueue(socket) {
  const state = { queue: [], waiters: [] }
  messageState.set(socket, state)
  socket.on('message', (payload) => {
    const message = JSON.parse(payload.toString())
    const waiter = state.waiters.shift()
    if (waiter) {
      clearTimeout(waiter.timer)
      waiter.resolve(message)
    } else {
      state.queue.push(message)
    }
  })
  socket.on('error', () => {})
  return state
}

function nextMessage(socket, timeoutMs = 3_000) {
  const state = messageState.get(socket)
  if (state.queue.length) return Promise.resolve(state.queue.shift())
  return new Promise((resolve, reject) => {
    const waiter = {
      resolve,
      timer: setTimeout(() => {
        const index = state.waiters.indexOf(waiter)
        if (index >= 0) state.waiters.splice(index, 1)
        reject(new Error('Timed out waiting for WebSocket message'))
      }, timeoutMs),
    }
    state.waiters.push(waiter)
  })
}

async function connect(url) {
  const socket = new WebSocket(url)
  startMessageQueue(socket)
  await new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  return socket
}

async function connectAndSubscribe(url) {
  const socket = await connect(url)
  const subscription = await nextMessage(socket)
  expect(subscription.type).toBe('subscribed')
  return { socket, subscription }
}

async function connectAndSync(url) {
  const connected = await connectAndSubscribe(url)
  const messages = await collectUntilSync(connected.socket)
  return { ...connected, messages }
}

async function collectUntilSync(socket, messages = []) {
  while (true) {
    const message = await nextMessage(socket)
    messages.push(message)
    if (message.type === 'sync_complete') return messages
  }
}

async function waitForClientCount(hub, matchId, count) {
  const deadline = Date.now() + 1_000
  while (Date.now() < deadline) {
    if (hub.getClientCount(matchId) === count) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect(hub.getClientCount(matchId)).toBe(count)
}

function persistedBall(matchId, seq, { cycle = 1, innings = 1, legalBalls = seq, inningsRuns = seq } = {}) {
  return {
    id: seq,
    matchId,
    seq,
    cycle,
    inningsId: cycle * 10 + innings,
    overNumber: Math.floor((legalBalls - 1) / 6) + 1,
    ballNumber: ((legalBalls - 1) % 6) + 1,
    strikerId: 1,
    nonStrikerId: 2,
    bowlerId: 3,
    batRuns: 1,
    extras: 0,
    extraType: null,
    isLegal: true,
    isWicket: false,
    inningsRuns,
    inningsWickets: 0,
    legalBalls,
    createdAt: new Date(`2026-12-22T12:00:${String(seq % 60).padStart(2, '0')}.000Z`),
    innings: { number: innings },
    striker: { id: 1, name: 'Batter' },
    nonStriker: { id: 2, name: 'Partner' },
    bowler: { id: 3, name: 'Bowler' },
  }
}

function liveEvent(matchId, seq, overrides = {}) {
  return serializeBallEvent(persistedBall(matchId, seq, overrides))
}

async function startHarness({
  matchStates = { demo: 0, other: 0 },
  ballRows = [],
  preflightLookup,
  findBalls,
  findCommentaryRows,
  summaryRows = [],
  subscribe,
  ...hubOptions
} = {}) {
  const defaultLookup = async (id) => matchStates[id] === undefined ? null : { id, lastSeq: matchStates[id] }
  const lookupBeforeUpgrade = preflightLookup ?? defaultLookup
  const queryBalls = findBalls ?? (async ({ where, take }) => ballRows
    .filter((ball) => ball.matchId === where.matchId && ball.seq > where.seq.gt && ball.seq <= (where.seq.lte ?? Infinity))
    .sort((a, b) => a.seq - b.seq)
    .slice(0, take))
  const queryCommentaryRows = findCommentaryRows ?? (async ({ where, take }) => ballRows
    .filter((ball) => ball.matchId === where.matchId && ball.seq > where.seq.gt && ball.seq <= where.seq.lte &&
      typeof ball.commentary === 'string' && ball.commentarySource)
    .sort((a, b) => b.seq - a.seq)
    .slice(0, take))

  const prismaProvider = () => ({
    $queryRaw: async () => ballRows.map((ball) => ({
      ...ball,
      matchExists: true,
      innings: typeof ball.innings === 'object' ? ball.innings.number : ball.innings,
      overNumber: ball.overNumber,
      ballNumber: ball.ballNumber,
    })),
    match: { findUnique: ({ where }) => lookupBeforeUpgrade(where.id) },
    ball: { findMany: (query) => query.where.commentarySource ? queryCommentaryRows(query) : queryBalls(query) },
    inningsSummary: { findMany: vi.fn(async ({ where }) => summaryRows.filter((row) => row.matchId === where.matchId)) },
    $transaction: (callback, _options) => callback({
      match: { findUnique: ({ where }) => lookupBoundary(where.id) },
      ball: { findMany: queryBalls },
    }),
  })
  const server = createServer(createApp({ prismaProvider, simulatorStarter: vi.fn() }))
  const hub = createWebSocketHub({ server, prismaProvider, subscribe, ...hubOptions })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const harness = {
    hub,
    server,
    url: `ws://127.0.0.1:${address.port}`,
    async close() {
      await hub.close()
      if (server.listening) await new Promise((resolve) => server.close(resolve))
    },
  }
  harnesses.push(harness)
  return harness
}

function rejectedStatus(url, options) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options)
    socket.on('error', () => {})
    socket.once('unexpected-response', (_request, response) => {
      const status = response.statusCode
      response.resume()
      resolve(status)
    })
    socket.once('open', () => {
      socket.close()
      reject(new Error('Expected WebSocket upgrade to be rejected'))
    })
    setTimeout(() => reject(new Error('Timed out waiting for upgrade rejection')), 1_000).unref?.()
  })
}

async function waitForClose(socket) {
  if (socket.readyState === WebSocket.CLOSED) return null
  return new Promise((resolve) => socket.once('close', (code) => resolve(code)))
}

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()))
})

describe('WebSocket replay and live delivery hub', () => {
  it('replays innings summaries as separate events without changing the delivery cursor', async () => {
    const summaryRows = [{
      matchId: 'demo', cycle: 2, inningsNumber: 1,
      highlights: ['Team scored 10/1.', 'Player made 8 runs.', 'One four was recorded.'],
      source: 'fallback', fallbackReason: 'quota_exhausted', generatedAt: new Date('2026-12-24T12:00:00.000Z'),
    }]
    const { url } = await startHarness({ matchStates: { demo: 0 }, summaryRows })
    const { socket } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const summary = await nextMessage(socket)

    expect(summary).toMatchObject({ type: 'innings_summary', matchId: 'demo', cycle: 2, innings: 1, source: 'fallback', highlights: summaryRows[0].highlights })
    expect(summary.generatedAt).toBe('2026-12-24T12:00:00.000Z')
    expect(harnesses.at(-1).hub.getClientCount('demo')).toBe(1)
    socket.close()
  })

  it('broadcasts a newly published summary as a live control event without advancing ball seq', async () => {
    const { url, hub } = await startHarness({ matchStates: { demo: 0 } })
    const { socket } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const summary = {
      type: 'innings_summary', matchId: 'demo', cycle: 3, innings: 2,
      highlights: ['India scored 168/8.', 'Asha Batter led with 50 runs.', 'Ravi Bowler took 3 wickets.'],
      source: 'ai', fallbackReason: null, generatedAt: new Date('2026-12-24T12:00:00.000Z').toISOString(),
    }
    publishMatchEvent(summary)
    const received = await nextMessage(socket)

    expect(received).toEqual(summary)
    expect(hub.getClientCount('demo')).toBe(1)
    socket.close()
  })

  it('replays only sequences greater than since in strict order, then marks synchronization complete', async () => {
    const history = [1, 2, 3, 4].map((seq) => persistedBall('demo', seq))
    const { url } = await startHarness({ matchStates: { demo: 4 }, ballRows: history })
    const { socket, subscription } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=2`)
    const messages = await collectUntilSync(socket)

    expect(subscription).toEqual({ type: 'subscribed', matchId: 'demo', since: 2, headSeq: 4, replay: 'in_progress' })
    expect(messages.map((event) => event.type === 'ball' ? event.seq : event.type)).toEqual([3, 4, 'sync_complete'])
    expect(messages.at(-1)).toEqual({ type: 'sync_complete', matchId: 'demo', lastSeq: 4 })
    socket.close()
  })

  it('replays from since zero without skipping sequence one', async () => {
    const { url } = await startHarness({
      matchStates: { demo: 2 },
      ballRows: [persistedBall('demo', 1), persistedBall('demo', 2)],
    })
    const { socket, messages } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)

    expect(messages.map((event) => event.type === 'ball' ? event.seq : event.type)).toEqual([1, 2, 'sync_complete'])
    expect(messages.at(-1).type).toBe('sync_complete')
    socket.close()
  })

  it('completes immediately when since equals the current match sequence', async () => {
    const findBalls = vi.fn(async () => [])
    const { url } = await startHarness({ matchStates: { demo: 3 }, findBalls })
    const { socket, messages } = await connectAndSync(`${url}/ws?matchId=demo&since=3`)

    expect(messages).toEqual([{ type: 'sync_complete', matchId: 'demo', lastSeq: 3 }])
    expect(findBalls).not.toHaveBeenCalled()
    socket.close()
  })

  it.each([
    ['/ws', 400],
    ['/ws?matchId=demo', 400],
    ['/ws?matchId=bad%20id&since=0', 400],
    ['/ws?matchId=demo&since=-1', 400],
    ['/ws?matchId=demo&since=1.5', 400],
    ['/ws?matchId=demo&since=1&since=2', 400],
    ['/ws?matchId=demo&since=0&unknown=x', 400],
    ['/not-ws?matchId=demo&since=0', 404],
    ['/ws?matchId=demo&since=13', 400],
  ])('rejects invalid subscription %s with HTTP %s', async (path, status) => {
    const { url } = await startHarness({ matchStates: { demo: 12 } })
    await expect(rejectedStatus(`${url}${path}`)).resolves.toBe(status)
  })

  it('rejects a subscription to an unknown match', async () => {
    const { url } = await startHarness()
    await expect(rejectedStatus(`${url}/ws?matchId=missing&since=0`)).resolves.toBe(404)
  })

  it('replays the complete history from zero in bounded database batches without truncation', async () => {
    const history = Array.from({ length: 205 }, (_unused, index) => persistedBall('demo', index + 1))
    const takes = []
    const findBalls = async (args) => {
      takes.push(args.take)
      return history
        .filter((ball) => ball.seq > args.where.seq.gt && ball.seq <= args.where.seq.lte)
        .slice(0, args.take)
    }
    const { url } = await startHarness({ matchStates: { demo: 205 }, ballRows: history, findBalls })
    const { socket, messages } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const replayedSeq = messages.filter((event) => event.type === 'ball').map((event) => event.seq)

    expect(takes).toEqual([100, 100, 100])
    expect(replayedSeq).toEqual(Array.from({ length: 205 }, (_unused, index) => index + 1))
    expect(messages.at(-1)).toEqual({ type: 'sync_complete', matchId: 'demo', lastSeq: 205 })
    socket.close()
  })

  it('handles replay across innings and simulator-cycle transitions using the global sequence', async () => {
    const history = [
      persistedBall('demo', 1, { cycle: 1, innings: 1, legalBalls: 1 }),
      persistedBall('demo', 2, { cycle: 1, innings: 2, legalBalls: 1 }),
      persistedBall('demo', 3, { cycle: 2, innings: 1, legalBalls: 1 }),
    ]
    const { url } = await startHarness({ matchStates: { demo: 3 }, ballRows: history })
    const { socket, messages } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const replayed = messages.filter((event) => event.type === 'ball')

    expect(replayed.map(({ seq, cycle, innings }) => [seq, cycle, innings])).toEqual([
      [1, 1, 1], [2, 1, 2], [3, 2, 1],
    ])
    socket.close()
  })

  it('replays post-commit events published during the shared head lookup without duplicates', async () => {
    const boundaryStarted = deferred()
    const boundary = deferred()
    const history = [persistedBall('demo', 1), persistedBall('demo', 2)]
    const { url } = await startHarness({
      matchStates: { demo: 2 },
      ballRows: history,
      preflightLookup: async () => {
        boundaryStarted.resolve()
        return boundary.promise
      },
    })
    const socketPromise = connect(`${url}/ws?matchId=demo&since=0`)
    await boundaryStarted.promise
    publishBall(liveEvent('demo', 1))
    publishBall(liveEvent('demo', 2))
    boundary.resolve({ id: 'demo', lastSeq: 2 })
    const socket = await socketPromise
    const ack = await nextMessage(socket)
    const messages = await collectUntilSync(socket)

    expect(ack).toMatchObject({ type: 'subscribed', since: 0, headSeq: 2, replay: 'in_progress' })
    expect(messages.map((event) => event.type === 'ball' ? event.seq : event.type)).toEqual([1, 2, 'sync_complete'])
    socket.close()
  })

  it('captures an event committed between preflight validation and WebSocket registration', async () => {
    const history = [persistedBall('demo', 1)]
    let lookupCount = 0
    const { url } = await startHarness({
      matchStates: { demo: 0 },
      ballRows: history,
      preflightLookup: async (id) => {
        lookupCount += 1
        if (lookupCount === 1) {
          // Simulate the commit/bus publication after the preflight read but
          // before the upgraded client is registered with the hub.
          publishBall(liveEvent(id, 1))
          return { id, lastSeq: 0 }
        }
        return { id, lastSeq: 1 }
      },
    })
    const socket = await connect(`${url}/ws?matchId=demo&since=0`)
    await nextMessage(socket)
    const messages = await collectUntilSync(socket)

    expect(messages.map((event) => event.type === 'ball' ? event.seq : event.type)).toEqual([1, 'sync_complete'])
    socket.close()
  })

  it('buffers live events arriving while a historical page is being fetched', async () => {
    const pageStarted = deferred()
    const page = deferred()
    const history = [persistedBall('demo', 1), persistedBall('demo', 2)]
    const { url } = await startHarness({
      matchStates: { demo: 2 },
      findBalls: async () => {
        pageStarted.resolve()
        return page.promise
      },
    })
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    await pageStarted.promise
    publishBall(liveEvent('demo', 3))
    publishBall(liveEvent('demo', 4))
    page.resolve(history)
    const messages = await collectUntilSync(socket)

    expect(messages.map((event) => event.type === 'ball' ? event.seq : event.type)).toEqual([1, 2, 3, 4, 'sync_complete'])
    socket.close()
  })

  it('buffers live events that arrive while a replay frame is being sent, then drains before live mode', async () => {
    const firstReplaySendStarted = deferred()
    const sendGate = deferred()
    let delayed = false
    const sendFrame = (client, payload, callback) => {
      const message = JSON.parse(payload)
      client.send(payload, (error) => {
        if (!error && message.type === 'ball' && message.seq === 1 && !delayed) {
          delayed = true
          firstReplaySendStarted.resolve()
          void sendGate.promise.then(() => callback(error))
          return
        }
        callback(error)
      })
    }
    const { url } = await startHarness({
      matchStates: { demo: 2 },
      ballRows: [persistedBall('demo', 1), persistedBall('demo', 2)],
      sendFrame,
    })
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    expect((await nextMessage(socket)).seq).toBe(1)
    await firstReplaySendStarted.promise
    publishBall(liveEvent('demo', 3))
    sendGate.resolve()
    const messages = await collectUntilSync(socket)

    expect(messages.map((event) => event.type === 'ball' ? event.seq : event.type)).toEqual([2, 3, 'sync_complete'])
    socket.close()
  })

  it('does not emit duplicate events published at the replay boundary', async () => {
    const boundaryStarted = deferred()
    const boundary = deferred()
    const { url } = await startHarness({
      matchStates: { demo: 2 },
      ballRows: [persistedBall('demo', 1), persistedBall('demo', 2)],
      preflightLookup: async () => {
        boundaryStarted.resolve()
        return boundary.promise
      },
    })
    const socketPromise = connect(`${url}/ws?matchId=demo&since=0`)
    await boundaryStarted.promise
    publishBall(liveEvent('demo', 1))
    publishBall(liveEvent('demo', 2))
    publishBall(liveEvent('demo', 3))
    boundary.resolve({ id: 'demo', lastSeq: 2 })
    const socket = await socketPromise
    await nextMessage(socket)
    const messages = await collectUntilSync(socket)

    expect(messages.map((event) => event.type === 'ball' ? event.seq : event.type)).toEqual([1, 2, 3, 'sync_complete'])
    socket.close()
  })

  it('closes with a recoverable gap error instead of skipping a missing persisted sequence', async () => {
    const { url } = await startHarness({
      matchStates: { demo: 3 },
      ballRows: [persistedBall('demo', 1), persistedBall('demo', 3)],
    })
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    const messages = await collectUntilError(socket)

    expect(messages.map((event) => event.type === 'ball' ? event.seq : event.code)).toEqual([1, 'sequence_gap'])
    expect(messages.at(-1)).toMatchObject({ expectedSeq: 2, receivedSeq: 3 })
    expect(await waitForClose(socket)).toBe(1011)
  })

  it('detects a live sequence gap and closes so the client can retry from its cursor', async () => {
    const { url } = await startHarness()
    const { socket } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const errorPromise = nextMessage(socket)

    publishBall(liveEvent('demo', 2))

    await expect(errorPromise).resolves.toMatchObject({
      type: 'error', code: 'sequence_gap', expectedSeq: 1, receivedSeq: 2,
    })
    expect(await waitForClose(socket)).toBe(1011)
  })

  it('replays independently for simultaneous clients with different cursors', async () => {
    const history = [1, 2, 3].map((seq) => persistedBall('demo', seq))
    const { url } = await startHarness({ matchStates: { demo: 3 }, ballRows: history })
    const firstPromise = connectAndSubscribe(`${url}/ws?matchId=demo&since=1`)
    const secondPromise = connectAndSubscribe(`${url}/ws?matchId=demo&since=2`)
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    const [firstMessages, secondMessages] = await Promise.all([
      collectUntilSync(first.socket),
      collectUntilSync(second.socket),
    ])

    expect(firstMessages.filter((event) => event.type === 'ball').map((event) => event.seq)).toEqual([2, 3])
    expect(secondMessages.filter((event) => event.type === 'ball').map((event) => event.seq)).toEqual([3])
    first.socket.close()
    second.socket.close()
  })

  it('recovers a client disconnecting during replay without retaining its buffer', async () => {
    const pageStarted = deferred()
    const page = deferred()
    const { url, hub } = await startHarness({
      matchStates: { demo: 2 },
      findBalls: async () => {
        pageStarted.resolve()
        return page.promise
      },
    })
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    await pageStarted.promise
    const closed = waitForClose(socket)
    socket.close()
    await closed
    await waitForClientCount(hub, 'demo', 0)
    page.resolve([persistedBall('demo', 1), persistedBall('demo', 2)])

    expect(hub.getClientCount('demo')).toBe(0)
  })

  it('reports database failures during replay without exposing details or retaining the client', async () => {
    const { url, hub } = await startHarness({
      matchStates: { demo: 1 },
      findBalls: async () => { throw new Error('private database detail') },
    })
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    const error = await nextMessage(socket)

    expect(error).toEqual({
      type: 'error',
      code: 'replay_failed',
      message: 'Replay failed; reconnect from the last processed sequence.',
    })
    expect(JSON.stringify(error)).not.toContain('private database detail')
    expect(await waitForClose(socket)).toBe(1011)
    await waitForClientCount(hub, 'demo', 0)
  })

  it('bounds the per-client live buffer and closes an overflowing replay safely', async () => {
    const pageStarted = deferred()
    const page = deferred()
    const { url, hub } = await startHarness({
      matchStates: { demo: 1 },
      findBalls: async () => {
        pageStarted.resolve()
        return page.promise
      },
      maxReplayBufferBytes: 32,
    })
    const socket = await connect(`${url}/ws?matchId=demo&since=0`)
    await expect(nextMessage(socket)).resolves.toMatchObject({ type: 'subscribed' })
    await pageStarted.promise
    const errorPromise = nextMessage(socket)
    const closed = waitForClose(socket)
    publishBall(liveEvent('demo', 2, { batsman: { id: 1, name: 'x'.repeat(100) } }))

    await expect(errorPromise).resolves.toMatchObject({ type: 'error', code: 'replay_buffer_overflow' })
    expect(await closed).toBe(1013)
    page.resolve([persistedBall('demo', 1)])
    await waitForClientCount(hub, 'demo', 0)
  })

  it('sends normal live events after replay and sync_complete', async () => {
    const { url } = await startHarness({
      matchStates: { demo: 1 },
      ballRows: [persistedBall('demo', 1)],
    })
    const { socket, messages } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    expect(messages.map((event) => event.type)).toEqual(['ball', 'sync_complete'])
    const live = liveEvent('demo', 2)
    const livePromise = nextMessage(socket)

    publishBall(live)

    await expect(livePromise).resolves.toEqual(live)
    const nextLivePromise = nextMessage(socket)
    publishBall(live) // Duplicate sequence is ignored.
    publishBall(liveEvent('demo', 1)) // Stale sequence is ignored.
    const nextLive = liveEvent('demo', 3)
    publishBall(nextLive)
    await expect(nextLivePromise).resolves.toEqual(nextLive)
    socket.close()
  })

  it('broadcasts match-scoped leaderboard updates without changing the ball cursor', async () => {
    const { url } = await startHarness({ matchStates: { demo: 0, other: 0 } })
    const { socket } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const { socket: otherSocket } = await connectAndSync(`${url}/ws?matchId=other&since=0`)
    const leaderboardPromise = nextMessage(socket)
    const update = {
      type: 'leaderboard_update', matchId: 'demo', cycle: 2, innings: 1, over: 4, lastSeq: 19,
      leaderboard: [{ rank: 1, user: { id: 7, name: 'Fan' }, points: 10, predictions: 1 }],
    }
    const otherEvent = { type: 'leaderboard_update', matchId: 'other', leaderboard: [] }
    const otherPromise = nextMessage(otherSocket)
    publishMatchEvent(otherEvent)
    await expect(otherPromise).resolves.toEqual(otherEvent)
    publishMatchEvent(update)
    await expect(leaderboardPromise).resolves.toEqual(update)

    const ball = liveEvent('demo', 1)
    const ballPromise = nextMessage(socket)
    publishBall(ball)
    await expect(ballPromise).resolves.toEqual(ball)
    socket.close()
    otherSocket.close()
  })

  it('coalesces leaderboard snapshots during replay and sends the latest after sync_complete', async () => {
    const pageStarted = deferred()
    const page = deferred()
    const { url } = await startHarness({
      matchStates: { demo: 1 },
      findBalls: async () => { pageStarted.resolve(); return page.promise },
    })
    const socket = await connect(`${url}/ws?matchId=demo&since=0`)
    await expect(nextMessage(socket)).resolves.toMatchObject({ type: 'subscribed', headSeq: 1 })
    await pageStarted.promise
    publishMatchEvent({ type: 'leaderboard_update', matchId: 'demo', leaderboard: [{ rank: 2 }] })
    const latest = { type: 'leaderboard_update', matchId: 'demo', leaderboard: [{ rank: 1 }] }
    publishMatchEvent(latest)
    page.resolve([persistedBall('demo', 1)])

    await expect(nextMessage(socket)).resolves.toMatchObject({ type: 'ball', seq: 1 })
    await expect(nextMessage(socket)).resolves.toMatchObject({ type: 'sync_complete', lastSeq: 1 })
    await expect(nextMessage(socket)).resolves.toEqual(latest)
    socket.close()
  })

  it('keeps every chat event in order across replay and isolates it by match', async () => {
    const pageStarted = deferred()
    const page = deferred()
    const { url, hub } = await startHarness({
      matchStates: { demo: 1, other: 0 },
      findBalls: async () => { pageStarted.resolve(); return page.promise },
    })
    const socket = await connect(`${url}/ws?matchId=demo&since=0`)
    const { socket: otherSocket } = await connectAndSync(`${url}/ws?matchId=other&since=0`)
    expect((await nextMessage(socket)).type).toBe('subscribed')
    await pageStarted.promise
    const first = { type: 'chat_message', matchId: 'demo', message: { id: 31, matchId: 'demo', text: 'First', moderationStatus: 'approved' } }
    const second = { type: 'chat_message', matchId: 'demo', message: { id: 32, matchId: 'demo', text: 'Second', moderationStatus: 'approved' } }
    publishMatchEvent(first)
    publishMatchEvent(second)
    const otherIsolated = noMessageWithin(otherSocket)
    page.resolve([persistedBall('demo', 1)])

    await expect(nextMessage(socket)).resolves.toMatchObject({ type: 'ball', seq: 1 })
    await expect(nextMessage(socket)).resolves.toMatchObject({ type: 'sync_complete', lastSeq: 1 })
    await expect(nextMessage(socket)).resolves.toEqual(first)
    await expect(nextMessage(socket)).resolves.toEqual(second)
    await otherIsolated
    socket.close()
    otherSocket.close()
    await waitForClientCount(hub, 'demo', 0)
  })

  it('fans out a committed chat frame to all subscribers of only that match', async () => {
    const { url, hub } = await startHarness({ matchStates: { demo: 0, other: 0 } })
    const { socket: first } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const { socket: second } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const { socket: unrelated } = await connectAndSync(`${url}/ws?matchId=other&since=0`)
    const frame = {
      type: 'chat_message', matchId: 'demo',
      message: { id: 88, matchId: 'demo', text: 'Match point!', moderationStatus: 'approved', user: { id: 8, name: 'Fan' }, createdAt: new Date().toISOString() },
    }
    const firstReceived = nextMessage(first)
    const secondReceived = nextMessage(second)
    const unrelatedStayedQuiet = noMessageWithin(unrelated)
    publishMatchEvent(frame)

    await expect(firstReceived).resolves.toEqual(frame)
    await expect(secondReceived).resolves.toEqual(frame)
    await unrelatedStayedQuiet
    first.close()
    second.close()
    unrelated.close()
    await waitForClientCount(hub, 'demo', 0)
  })

  it('never broadcasts pending or rejected chat messages', async () => {
    const { url, hub } = await startHarness({ matchStates: { demo: 0 } })
    const { socket } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const noPendingFrame = noMessageWithin(socket)
    publishMatchEvent({ type: 'chat_message', matchId: 'demo', message: { id: 90, matchId: 'demo', moderationStatus: 'pending', text: 'pending' } })
    publishMatchEvent({ type: 'chat_message', matchId: 'demo', message: { id: 91, matchId: 'demo', moderationStatus: 'rejected', text: 'rejected' } })
    await noPendingFrame
    socket.close()
    await waitForClientCount(hub, 'demo', 0)
  })

  it('delivers 25 live events under one second on the controlled loopback transport', async () => {
    const { url } = await startHarness()
    const { socket } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const latencies = []
    for (let seq = 1; seq <= 25; seq += 1) {
      const event = liveEvent('demo', seq)
      const receivedPromise = nextMessage(socket)
      const startedAt = performance.now()
      publishBall(event)
      const received = await receivedPromise
      latencies.push(performance.now() - startedAt)
      expect(received).toEqual(event)
    }
    const sorted = [...latencies].sort((a, b) => a - b)
    const median = sorted[Math.floor(sorted.length / 2)]
    const maximum = Math.max(...latencies)
    expect(maximum).toBeLessThan(1_000)
    console.info(`Controlled publish-to-client latency: n=25, median=${median.toFixed(2)} ms, max=${maximum.toFixed(2)} ms`)
    socket.close()
  })

  it('keeps REST ball-history and replay WebSocket event payloads identical', async () => {
    const row = persistedBall('demo', 1, { cycle: 2, innings: 2 })
    const { url, server } = await startHarness({ matchStates: { demo: 1 }, ballRows: [row] })
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    const replayEvent = await nextMessage(socket)
    const restResponse = await request(server).get('/api/matches/demo/balls?since=0')

    expect(restResponse.status).toBe(200)
    expect(replayEvent).toEqual(serializeBallEvent(row))
    expect(restResponse.body.balls[0]).toEqual({
      ...replayEvent,
      commentary: null,
      commentarySource: null,
      commentaryFallbackReason: null,
      commentaryGeneratedAt: null,
    })
    socket.close()
  })

  it('keeps responsive clients alive through ping/pong heartbeats', async () => {
    const { url, hub } = await startHarness({ heartbeatIntervalMs: 20 })
    const { socket } = await connectAndSync(`${url}/ws?matchId=demo&since=0`)

    await new Promise((resolve) => setTimeout(resolve, 90))

    expect(socket.readyState).toBe(WebSocket.OPEN)
    expect(hub.getClientCount('demo')).toBe(1)
    socket.close()
  })

  it('fans the same live event to multiple subscribers and isolates other matches', async () => {
    const { url } = await startHarness()
    const first = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const second = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const other = await connectAndSync(`${url}/ws?matchId=other&since=0`)
    const event = liveEvent('demo', 1)
    const received = Promise.all([nextMessage(first.socket), nextMessage(second.socket)])
    const otherStillIsolated = noMessageWithin(other.socket)

    publishBall(event)

    await expect(received).resolves.toEqual([event, event])
    await expect(otherStillIsolated).resolves.toBe(true)
    first.socket.close()
    second.socket.close()
    other.socket.close()
  })

  it('removes clients, heartbeat, upgrade hook, and bus listener on disconnect and shutdown', async () => {
    const listeners = new Set()
    const unsubscribe = vi.fn((listener) => listeners.delete(listener))
    const subscribe = vi.fn((listener) => {
      listeners.add(listener)
      return () => unsubscribe(listener)
    })
    const { url, hub, server } = await startHarness({ subscribe })
    const socket = await connect(`${url}/ws?matchId=demo&since=0`)
    await nextMessage(socket)
    await nextMessage(socket)
    expect(hub.getClientCount('demo')).toBe(1)

    socket.close()
    await waitForClientCount(hub, 'demo', 0)
    const activeClient = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    const activeClose = waitForClose(activeClient.socket)
    await hub.close()
    await activeClose

    expect(listeners.size).toBe(0)
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(hub.getClientCount('demo')).toBe(0)
    expect(server.listenerCount('upgrade')).toBe(0)
  })

  it('closes failed and slow clients without interrupting healthy subscribers', async () => {
    let subscriberNumber = 0
    const sendFrame = (client, payload, callback) => {
      const message = JSON.parse(payload)
      if (message.type === 'ball' && client.failedDelivery) throw new Error('simulated send failure')
      if (message.type === 'subscribed') {
        subscriberNumber += 1
        client.testSubscriberNumber = subscriberNumber
        if (subscriberNumber === 1) client.failedDelivery = true
      }
      if (message.type === 'sync_complete' && client.testSubscriberNumber === 2) {
        Object.defineProperty(client, 'bufferedAmount', { get: () => 257 })
      }
      client.send(payload, callback)
    }
    const { url, hub } = await startHarness({ sendFrame, maxBufferedBytes: 256, maxReplayBufferBytes: 10_000 })
    const failing = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const slow = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const healthy = await connectAndSync(`${url}/ws?matchId=demo&since=0`)
    const healthyMessage = nextMessage(healthy.socket)
    const slowClosed = waitForClose(slow.socket)
    publishBall(liveEvent('demo', 1))

    await expect(healthyMessage).resolves.toEqual(liveEvent('demo', 1))
    await expect(slowClosed).resolves.toBe(1013)
    await waitForClientCount(hub, 'demo', 1)
    failing.socket.terminate()
    healthy.socket.terminate()
  })

  it('recovers stored commentary from its own cursor after delivery synchronization', async () => {
    const row = {
      ...persistedBall('demo', 4),
      commentary: 'Four for Batter.', commentarySource: 'fallback', commentaryFallbackReason: 'quota_exhausted',
      commentaryGeneratedAt: new Date('2026-12-24T12:00:00.000Z'),
    }
    const { url } = await startHarness({ matchStates: { demo: 4 }, ballRows: [row] })
    const { socket, messages } = await connectAndSync(`${url}/ws?matchId=demo&since=4&commentarySince=2`)
    expect(messages).toEqual([{ type: 'sync_complete', matchId: 'demo', lastSeq: 4 }])

    await expect(nextMessage(socket)).resolves.toEqual({
      type: 'commentary_update', matchId: 'demo', seq: 4, cycle: 1, innings: 1, over: 1, ball: 4,
      commentary: {
        text: 'Four for Batter.', source: 'fallback', fallbackReason: 'quota_exhausted',
        generatedAt: '2026-12-24T12:00:00.000Z',
      },
    })
    socket.close()
  })

  it('rejects malformed commentary cursors and keeps commentary match-scoped', async () => {
    const { url } = await startHarness({ matchStates: { demo: 0, other: 0 } })
    await expect(rejectedStatus(`${url}/ws?matchId=demo&since=0&commentarySince=-1`)).resolves.toBe(400)
    const demo = await connectAndSync(`${url}/ws?matchId=demo&since=0&commentarySince=0`)
    const other = await connectAndSync(`${url}/ws?matchId=other&since=0&commentarySince=0`)
    const event = {
      type: 'commentary_update', matchId: 'demo', seq: 1, cycle: 1, innings: 1, over: 1, ball: 1,
      commentary: { text: 'A single.', source: 'ai', fallbackReason: null, generatedAt: '2026-12-24T12:00:00.000Z' },
    }
    publishCommentary({ type: 'commentary', ...event.commentary, matchId: 'demo', seq: 1, cycle: 1, innings: 1, over: 1, ball: 1 })
    await expect(noMessageWithin(demo.socket)).resolves.toBe(true)
    publishMatchEvent(event)
    await expect(nextMessage(demo.socket)).resolves.toMatchObject({ type: 'commentary_update', matchId: 'demo', seq: 1 })
    await expect(noMessageWithin(other.socket)).resolves.toBe(true)
    demo.socket.close()
    other.socket.close()
  })

  it('broadcasts commentary independently and does not advance delivery replay state', async () => {
    const { url } = await startHarness({ matchStates: { demo: 0 } })
    const { socket } = await connectAndSync(`${url}/ws?matchId=demo&since=0&commentarySince=0`)
    publishMatchEvent({
      type: 'commentary_update', matchId: 'demo', seq: 1, cycle: 1, innings: 1, over: 1, ball: 1,
      commentary: { text: 'A single.', source: 'ai', fallbackReason: null, generatedAt: '2026-12-24T12:00:00.000Z' },
    })
    await expect(nextMessage(socket)).resolves.toMatchObject({ type: 'commentary_update', seq: 1 })
    publishBall(liveEvent('demo', 1))
    await expect(nextMessage(socket)).resolves.toEqual(liveEvent('demo', 1))
    socket.close()
  })

  it('allows importing the server entrypoint without starting a listener or simulator', async () => {
    const serverEntry = await import('../src/server.js')
    expect(typeof serverEntry.startServer).toBe('function')
  })

  it('checks configured browser origins before the WebSocket database lookup', async () => {
    const origin = 'https://fans.example.test'
    vi.stubEnv('BROWSER_ORIGINS', origin)
    try {
      const lookup = vi.fn(async () => ({ id: 'demo', lastSeq: 0 }))
      const { url } = await startHarness({ preflightLookup: lookup })
      const path = url + '/ws?matchId=demo&since=0'
      expect(await rejectedStatus(path, { origin: 'https://unrelated.example.test' })).toBe(403)
      expect(lookup).not.toHaveBeenCalled()
      const socket = new WebSocket(path, { origin })
      startMessageQueue(socket)
      await collectUntilSync(socket)
      socket.close()
      expect(lookup).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

function noMessageWithin(socket, timeoutMs = 75) {
  return new Promise((resolve) => {
    const onMessage = () => {
      clearTimeout(timer)
      socket.off('message', onMessage)
      resolve(false)
    }
    const timer = setTimeout(() => {
      socket.off('message', onMessage)
      resolve(true)
    }, timeoutMs)
    socket.on('message', onMessage)
  })
}

async function collectUntilError(socket) {
  const messages = []
  while (true) {
    const message = await nextMessage(socket)
    messages.push(message)
    if (message.type === 'error') return messages
  }
}
