import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { performance } from 'node:perf_hooks'
import WebSocket from 'ws'
import { createApp } from '../src/app.js'
import { publishBall } from '../src/services/ballBus.js'
import { createWebSocketHub } from '../src/services/websocketHub.js'

const harnesses = []
const messageState = new WeakMap()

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

function nextMessage(socket, timeoutMs = 2_000) {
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

async function waitForClientCount(hub, matchId, count) {
  const deadline = Date.now() + 1_000
  while (Date.now() < deadline) {
    if (hub.getClientCount(matchId) === count) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect(hub.getClientCount(matchId)).toBe(count)
}

async function startHarness({ matches = ['demo', 'other'], ...hubOptions } = {}) {
  const matchRows = new Map(matches.map((id) => [id, { id, lastSeq: 12 }]))
  const prismaProvider = () => ({
    match: {
      findUnique: vi.fn(async ({ where }) => matchRows.get(where.id) ?? null),
    },
  })
  const server = createServer(createApp({ prismaProvider, simulatorStarter: vi.fn() }))
  const hub = createWebSocketHub({ server, prismaProvider, ...hubOptions })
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

function ball(matchId, seq, extra = {}) {
  return {
    type: 'ball',
    matchId,
    seq,
    cycle: 1,
    innings: 1,
    over: 1,
    ball: seq,
    batsman: { id: 1, name: 'Batter' },
    nonStriker: { id: 2, name: 'Partner' },
    bowler: { id: 3, name: 'Bowler' },
    batRuns: 1,
    extras: 0,
    extraType: null,
    runs: 1,
    isLegal: true,
    isWicket: false,
    totalRuns: seq,
    totalWickets: 0,
    legalBalls: seq,
    committedAt: new Date().toISOString(),
    ...extra,
  }
}

function rejectedStatus(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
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

afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()))
})

describe('WebSocket live delivery hub', () => {
  it('accepts a valid match subscription and reports replay as deferred', async () => {
    const { url } = await startHarness()
    const { socket, subscription } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=4`)

    expect(subscription).toEqual({
      type: 'subscribed',
      matchId: 'demo',
      since: 4,
      headSeq: 12,
      replay: 'deferred',
    })
    socket.close()
  })

  it('keeps a peer connected when it responds to ping heartbeats', async () => {
    const { url, hub } = await startHarness({ heartbeatIntervalMs: 20 })
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)

    await new Promise((resolve) => setTimeout(resolve, 90))

    expect(socket.readyState).toBe(WebSocket.OPEN)
    expect(hub.getClientCount('demo')).toBe(1)
    socket.close()
  })

  it.each([
    ['/ws', 400],
    ['/ws?matchId=demo', 400],
    ['/ws?matchId=bad%20id', 400],
    ['/ws?matchId=demo&since=-1', 400],
    ['/ws?matchId=demo&since=1.5', 400],
    ['/ws?matchId=demo&since=1&since=2', 400],
    ['/ws?matchId=demo&since=0&unknown=x', 400],
    ['/not-ws?matchId=demo', 404],
    ['/ws?matchId=demo&since=13', 400],
  ])('rejects invalid connection request %s with HTTP %s', async (path, status) => {
    const { url } = await startHarness()
    await expect(rejectedStatus(`${url}${path}`)).resolves.toBe(status)
  })

  it('rejects subscriptions to unknown matches', async () => {
    const { url } = await startHarness()
    await expect(rejectedStatus(`${url}/ws?matchId=missing&since=0`)).resolves.toBe(404)
  })

  it('broadcasts live bus events with under-one-second local delivery latency', async () => {
    const { url } = await startHarness()
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    const latencies = []
    for (let seq = 13; seq < 38; seq += 1) {
      const event = ball('demo', seq)
      const receivedPromise = nextMessage(socket)
      const startedAt = performance.now()
      publishBall(event)
      const received = await receivedPromise
      latencies.push(performance.now() - startedAt)
      expect(received).toEqual(event)
    }

    const maxLatencyMs = Math.max(...latencies)
    const medianLatencyMs = [...latencies].sort((a, b) => a - b)[Math.floor(latencies.length / 2)]
    expect(maxLatencyMs).toBeLessThan(1_000)
    console.info(`Controlled publish-to-client latency: n=${latencies.length}, median=${medianLatencyMs.toFixed(2)} ms, max=${maxLatencyMs.toFixed(2)} ms`)
    socket.close()
  })

  it('sends the same event to every subscriber on its match', async () => {
    const { url } = await startHarness()
    const first = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    const second = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    const event = ball('demo', 13)
    const received = Promise.all([nextMessage(first.socket), nextMessage(second.socket)])

    publishBall(event)

    await expect(received).resolves.toEqual([event, event])
    first.socket.close()
    second.socket.close()
  })

  it('isolates events by match ID', async () => {
    const { url } = await startHarness()
    const demo = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    const other = await connectAndSubscribe(`${url}/ws?matchId=other&since=0`)
    const demoEvent = ball('demo', 13)
    const demoMessage = nextMessage(demo.socket)
    const noOtherMessage = noMessageWithin(other.socket)

    publishBall(demoEvent)

    await expect(demoMessage).resolves.toEqual(demoEvent)
    await expect(noOtherMessage).resolves.toBe(true)
    demo.socket.close()
    other.socket.close()
  })

  it('preserves event sequence order and drops duplicate or stale bus events', async () => {
    const { url } = await startHarness()
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    const receivedPromise = Promise.all([nextMessage(socket), nextMessage(socket)])

    publishBall(ball('demo', 13))
    publishBall(ball('demo', 13))
    publishBall(ball('demo', 12))
    publishBall(ball('demo', 14))

    const received = await receivedPromise
    expect(received.map((event) => event.seq)).toEqual([13, 14])
    socket.close()
  })

  it('cleans up a disconnected client and removes the ball-bus listener on shutdown', async () => {
    const listeners = new Set()
    const unsubscribe = vi.fn((listener) => listeners.delete(listener))
    const subscribe = vi.fn((listener) => {
      listeners.add(listener)
      return () => unsubscribe(listener)
    })
    const { url, hub, server } = await startHarness({ subscribe })
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    expect(hub.getClientCount('demo')).toBe(1)

    socket.close()
    await waitForClientCount(hub, 'demo', 0)
    const activeClient = await connect(`${url}/ws?matchId=demo&since=0`)
    await nextMessage(activeClient)
    const activeClose = new Promise((resolve) => activeClient.once('close', resolve))
    await hub.close()
    await activeClose

    expect(listeners.size).toBe(0)
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(hub.getClientCount('demo')).toBe(0)
    expect(server.listenerCount('upgrade')).toBe(0)
  })

  it('does not let a failed subscriber prevent delivery to a healthy subscriber', async () => {
    const sendFrame = (client, payload, callback) => {
      const message = JSON.parse(payload)
      if (message.type === 'ball' && client.failedDelivery) throw new Error('simulated send failure')
      if (message.type === 'subscribed' && message.since === 1) client.failedDelivery = true
      client.send(payload, callback)
    }
    const { url } = await startHarness({ sendFrame })
    const failed = await connectAndSubscribe(`${url}/ws?matchId=demo&since=1`)
    const healthy = await connectAndSubscribe(`${url}/ws?matchId=demo&since=2`)
    const event = ball('demo', 13)
    const received = nextMessage(healthy.socket)

    publishBall(event)

    await expect(received).resolves.toEqual(event)
    await waitForClientCount((await Promise.resolve({ hub: harnesses.at(-1).hub })).hub, 'demo', 1)
    failed.socket.terminate()
    healthy.socket.close()
  })

  it('closes a slow consumer without interrupting healthy subscribers', async () => {
    const sendFrame = (client, payload, callback) => {
      const message = JSON.parse(payload)
      if (message.type === 'subscribed' && message.since === 1) {
        Object.defineProperty(client, 'bufferedAmount', { get: () => 257 })
      }
      client.send(payload, callback)
    }
    const { url, hub } = await startHarness({ sendFrame, maxBufferedBytes: 256, closeGraceMs: 50 })
    const slow = await connectAndSubscribe(`${url}/ws?matchId=demo&since=1`)
    const healthy = await connectAndSubscribe(`${url}/ws?matchId=demo&since=2`)
    const slowClosed = new Promise((resolve) => slow.socket.once('close', (code) => resolve(code)))
    const event = ball('demo', 13)
    const received = nextMessage(healthy.socket)

    publishBall(event)

    await expect(received).resolves.toEqual(event)
    await expect(slowClosed).resolves.toBe(1013)
    await waitForClientCount(hub, 'demo', 1)
    healthy.socket.close()
  })

  it('answers client application messages with an explicit unsupported-message error', async () => {
    const { url } = await startHarness()
    const { socket } = await connectAndSubscribe(`${url}/ws?matchId=demo&since=0`)
    const response = nextMessage(socket)

    socket.send(JSON.stringify({ type: 'subscribe', matchId: 'other' }))

    await expect(response).resolves.toMatchObject({ type: 'error', code: 'unsupported_message' })
    await new Promise((resolve) => socket.once('close', resolve))
  })

  it('allows the server entrypoint to be imported without starting listeners or the simulator', async () => {
    const serverEntry = await import('../src/server.js')
    expect(typeof serverEntry.startServer).toBe('function')
  })
})
