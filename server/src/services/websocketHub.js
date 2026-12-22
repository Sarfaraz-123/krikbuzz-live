import { WebSocketServer, WebSocket } from 'ws'
import { logSafeError } from '../logging.js'
import { getPrismaClient } from '../db/client.js'
import { serializeBallEvent } from './ballEvent.js'
import { subscribeToBalls } from './ballBus.js'
import { parseSequence } from './sequence.js'

const MATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const REPLAY_BATCH_SIZE = 100

function rejectUpgrade(socket, status, message) {
  if (socket.destroyed) return
  const body = JSON.stringify({ error: message })
  const statusText = status === 400 ? 'Bad Request' : status === 404 ? 'Not Found' : 'Service Unavailable'
  socket.end(
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    'Connection: close\r\n' +
    'Content-Type: application/json; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
    body,
  )
}

function parseSubscription(requestUrl) {
  let url
  try {
    url = new URL(requestUrl, 'http://localhost')
  } catch {
    return { error: { status: 400, message: 'Invalid WebSocket URL' } }
  }

  if (url.pathname !== '/ws') return { error: { status: 404, message: 'WebSocket endpoint not found' } }
  for (const key of url.searchParams.keys()) {
    if (key !== 'matchId' && key !== 'since') {
      return { error: { status: 400, message: 'Unsupported WebSocket query parameter' } }
    }
  }

  const matchIds = url.searchParams.getAll('matchId')
  if (matchIds.length !== 1 || !MATCH_ID_PATTERN.test(matchIds[0])) {
    return { error: { status: 400, message: 'A valid matchId is required' } }
  }

  const sinceValues = url.searchParams.getAll('since')
  if (sinceValues.length !== 1) {
    return { error: { status: 400, message: 'A since sequence is required exactly once' } }
  }

  let since
  try {
    since = parseSequence(sinceValues[0])
  } catch {
    return { error: { status: 400, message: 'since must be a non-negative integer' } }
  }

  return { matchId: matchIds[0], since }
}

export function createWebSocketHub({
  server,
  prismaProvider = getPrismaClient,
  subscribe = subscribeToBalls,
  heartbeatIntervalMs = 30_000,
  maxBufferedBytes = 256 * 1024,
  maxReplayBufferBytes = 256 * 1024,
  maxReplayBufferEvents = 1_000,
  closeGraceMs = 500,
  sendFrame = (client, payload, callback) => client.send(payload, callback),
} = {}) {
  if (!server) throw new TypeError('An existing HTTP server is required')

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 * 1024 })
  const clientsByMatch = new Map()
  const stateByClient = new WeakMap()
  let closed = false
  let closePromise

  function detachState(state) {
    if (state.closed) return
    state.closed = true
    state.phase = 'closed'
    state.buffer.clear()
    state.bufferedBytes = 0
    stateByClient.delete(state.client)
    const clients = clientsByMatch.get(state.matchId)
    clients?.delete(state)
    if (clients?.size === 0) clientsByMatch.delete(state.matchId)
  }

  function terminateState(state) {
    detachState(state)
    try {
      state.client.terminate()
    } catch (error) {
      logSafeError('WebSocket client termination failed', error)
    }
  }

  function closeSlowState(state) {
    if (state.closed) return
    detachState(state)
    try {
      state.client.close(1013, 'Slow consumer')
    } catch {
      state.client.terminate()
    }
    const timer = setTimeout(() => {
      if (state.client.readyState !== WebSocket.CLOSED) state.client.terminate()
    }, closeGraceMs)
    timer.unref?.()
  }

  function sendFrameToClient(state, payload) {
    const client = state.client
    if (state.closed || client.readyState !== WebSocket.OPEN) return false
    if (client.bufferedAmount > maxBufferedBytes) {
      closeSlowState(state)
      return false
    }

    try {
      sendFrame(client, payload, (error) => {
        if (!error) return
        logSafeError('WebSocket delivery send failed', error)
        terminateState(state)
      })
      return true
    } catch (error) {
      logSafeError('WebSocket delivery send failed', error)
      terminateState(state)
      return false
    }
  }

  function sendFrameWithBackpressure(state, payload) {
    const client = state.client
    if (state.closed || client.readyState !== WebSocket.OPEN) return Promise.resolve(false)
    if (client.bufferedAmount > maxBufferedBytes) {
      closeSlowState(state)
      return Promise.resolve(false)
    }

    return new Promise((resolve) => {
      try {
        sendFrame(client, payload, (error) => {
          if (error) {
            logSafeError('WebSocket replay send failed', error)
            terminateState(state)
            resolve(false)
            return
          }
          if (!state.closed && client.bufferedAmount > maxBufferedBytes) {
            closeSlowState(state)
            resolve(false)
            return
          }
          resolve(!state.closed && client.readyState === WebSocket.OPEN)
        })
      } catch (error) {
        logSafeError('WebSocket replay send failed', error)
        terminateState(state)
        resolve(false)
      }
    })
  }

  function sendErrorAndClose(state, code, message, closeCode = 1011, details = undefined) {
    if (state.closed) return
    const frame = { type: 'error', code, message }
    if (details) Object.assign(frame, details)
    sendFrameToClient(state, JSON.stringify(frame))
    if (!state.closed) {
      const client = state.client
      detachState(state)
      try {
        client.close(closeCode, code)
      } catch {
        client.terminate()
      }
    }
  }

  function addBufferedEvent(state, event, payload) {
    if (event.seq <= state.since) return
    if (state.headSeq !== null && event.seq <= state.headSeq) return

    const existing = state.buffer.get(event.seq)
    if (existing) {
      if (existing.payload !== payload) {
        sendErrorAndClose(state, 'sequence_conflict', 'Conflicting events used the same sequence.')
      }
      return
    }

    const bytes = Buffer.byteLength(payload)
    if (state.buffer.size + 1 > maxReplayBufferEvents || state.bufferedBytes + bytes > maxReplayBufferBytes) {
      sendErrorAndClose(
        state,
        'replay_buffer_overflow',
        'Live events exceeded the replay buffer; reconnect from the last processed sequence.',
        1013,
      )
      return
    }

    state.buffer.set(event.seq, { seq: event.seq, payload, bytes })
    state.bufferedBytes += bytes
  }

  function broadcastBall(event) {
    if (closed || event?.type !== 'ball' || typeof event.matchId !== 'string' || !Number.isInteger(event.seq)) return
    let payload
    try {
      payload = JSON.stringify(event)
    } catch (error) {
      logSafeError('WebSocket ball serialization failed', error)
      return
    }

    const clients = clientsByMatch.get(event.matchId)
    if (!clients?.size) return
    for (const state of [...clients]) {
      if (state.phase === 'live') {
        if (event.seq <= state.lastSentSeq) continue
        if (event.seq !== state.lastSentSeq + 1) {
          sendErrorAndClose(state, 'sequence_gap', 'A delivery sequence is missing; reconnect from the last processed sequence.', 1011, {
            expectedSeq: state.lastSentSeq + 1,
            receivedSeq: event.seq,
          })
          continue
        }
        if (sendFrameToClient(state, payload)) state.lastSentSeq = event.seq
        continue
      }
      if (state.phase === 'syncing') addBufferedEvent(state, event, payload)
    }
  }

  function discardCoveredBufferedEvents(state, headSeq) {
    state.headSeq = headSeq
    for (const [seq, event] of state.buffer) {
      if (seq <= headSeq) {
        state.buffer.delete(seq)
        state.bufferedBytes -= event.bytes
      }
    }
  }

  async function replayHistory(state, headSeq) {
    let cursor = state.since
    while (!state.closed && cursor < headSeq) {
      const page = await prismaProvider().ball.findMany({
        where: { matchId: state.matchId, seq: { gt: cursor, lte: headSeq } },
        orderBy: { seq: 'asc' },
        take: REPLAY_BATCH_SIZE,
        include: {
          innings: { select: { number: true } },
          striker: { select: { id: true, name: true } },
          nonStriker: { select: { id: true, name: true } },
          bowler: { select: { id: true, name: true } },
        },
      })
      if (state.closed) return false
      if (page.length === 0) {
        sendErrorAndClose(state, 'sequence_gap', 'Persisted delivery history has a missing sequence.', 1011, {
          expectedSeq: state.lastSentSeq + 1,
          headSeq,
        })
        return false
      }

      for (const ball of page) {
        if (state.closed) return false
        const expectedSeq = state.lastSentSeq + 1
        if (ball.seq !== expectedSeq || ball.seq > headSeq) {
          sendErrorAndClose(state, 'sequence_gap', 'Persisted delivery history has a missing sequence.', 1011, {
            expectedSeq,
            receivedSeq: ball.seq,
            headSeq,
          })
          return false
        }

        let payload
        try {
          payload = JSON.stringify(serializeBallEvent(ball))
        } catch (error) {
          logSafeError('WebSocket replay serialization failed', error)
          sendErrorAndClose(state, 'replay_failed', 'Replay failed; reconnect from the last processed sequence.')
          return false
        }
        if (!await sendFrameWithBackpressure(state, payload)) return false
        state.lastSentSeq = ball.seq
        cursor = ball.seq
      }
    }
    return !state.closed
  }

  async function drainBufferedEvents(state) {
    while (!state.closed) {
      const pending = [...state.buffer.values()].sort((a, b) => a.seq - b.seq)
      state.buffer.clear()
      state.bufferedBytes = 0
      if (pending.length === 0) {
        // No await occurs between this check and phase change. New bus events
        // therefore either enter the buffer above or see the live phase below.
        const ready = sendFrameToClient(state, JSON.stringify({
          type: 'sync_complete',
          matchId: state.matchId,
          lastSeq: state.lastSentSeq,
        }))
        if (!ready || state.closed) return false
        state.phase = 'live'
        return true
      }

      for (const event of pending) {
        if (state.closed) return false
        if (event.seq <= state.lastSentSeq) continue
        const expectedSeq = state.lastSentSeq + 1
        if (event.seq !== expectedSeq) {
          sendErrorAndClose(state, 'sequence_gap', 'A delivery sequence is missing; reconnect from the last processed sequence.', 1011, {
            expectedSeq,
            receivedSeq: event.seq,
          })
          return false
        }
        if (!await sendFrameWithBackpressure(state, event.payload)) return false
        state.lastSentSeq = event.seq
      }
    }
    return false
  }

  async function synchronizeClient(state) {
    try {
      // The subscription is already registered and buffering before this
      // repeatable-read query establishes the replay high-water mark.
      const match = await prismaProvider().$transaction((tx) => tx.match.findUnique({
        where: { id: state.matchId },
        select: { id: true, lastSeq: true },
      }), { isolationLevel: 'RepeatableRead' })
      if (state.closed) return
      if (!match) {
        sendErrorAndClose(state, 'match_not_found', 'Match not found.', 4404)
        return
      }
      if (state.since > match.lastSeq) {
        sendErrorAndClose(state, 'invalid_cursor', 'since cannot be ahead of the current match sequence.', 1008, {
          lastSeq: match.lastSeq,
        })
        return
      }

      discardCoveredBufferedEvents(state, match.lastSeq)
      const acknowledged = sendFrameToClient(state, JSON.stringify({
        type: 'subscribed',
        matchId: state.matchId,
        since: state.since,
        headSeq: match.lastSeq,
        replay: 'in_progress',
      }))
      if (!acknowledged || state.closed) return

      if (!await replayHistory(state, match.lastSeq)) return
      if (!await drainBufferedEvents(state)) return
    } catch (error) {
      if (state.closed) return
      logSafeError('WebSocket replay failed', error)
      sendErrorAndClose(state, 'replay_failed', 'Replay failed; reconnect from the last processed sequence.')
    }
  }

  function onUpgrade(request, socket, head) {
    const subscription = parseSubscription(request.url ?? '')
    if (subscription.error) {
      rejectUpgrade(socket, subscription.error.status, subscription.error.message)
      return
    }

    void (async () => {
      let match
      try {
        match = await prismaProvider().match.findUnique({
          where: { id: subscription.matchId },
          select: { id: true, lastSeq: true },
        })
      } catch (error) {
        logSafeError('WebSocket match lookup failed', error)
        rejectUpgrade(socket, 503, 'Match service unavailable')
        return
      }

      if (closed) {
        rejectUpgrade(socket, 503, 'WebSocket service is shutting down')
        return
      }
      if (!match) {
        rejectUpgrade(socket, 404, 'Match not found')
        return
      }
      if (subscription.since > match.lastSeq) {
        rejectUpgrade(socket, 400, 'since cannot be ahead of the current match sequence')
        return
      }
      if (socket.destroyed) return

      wss.handleUpgrade(request, socket, head, (client) => {
        wss.emit('connection', client, request, subscription)
      })
    })().catch((error) => {
      logSafeError('WebSocket upgrade failed', error)
      rejectUpgrade(socket, 503, 'WebSocket service unavailable')
    })
  }

  wss.on('connection', (client, _request, subscription) => {
    if (closed) {
      client.close(1001, 'Server shutting down')
      return
    }

    const state = {
      client,
      matchId: subscription.matchId,
      since: subscription.since,
      lastSentSeq: subscription.since,
      headSeq: null,
      phase: 'syncing',
      buffer: new Map(),
      bufferedBytes: 0,
      closed: false,
    }
    stateByClient.set(client, state)
    const clients = clientsByMatch.get(state.matchId) ?? new Set()
    clients.add(state)
    clientsByMatch.set(state.matchId, clients)

    client.isAlive = true
    client.on('pong', () => { client.isAlive = true })
    client.on('close', () => detachState(state))
    client.on('error', (error) => {
      logSafeError('WebSocket client error', error)
      detachState(state)
    })
    client.on('message', () => {
      sendErrorAndClose(state, 'unsupported_message', 'Select a match with the matchId query parameter.', 1008)
    })

    void synchronizeClient(state)
  })

  server.on('upgrade', onUpgrade)
  const unsubscribe = subscribe(broadcastBall)
  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      const state = stateByClient.get(client)
      if (!state) continue
      if (!client.isAlive) {
        terminateState(state)
        continue
      }

      client.isAlive = false
      try {
        client.ping()
      } catch (error) {
        logSafeError('WebSocket heartbeat failed', error)
        terminateState(state)
      }
    }
  }, heartbeatIntervalMs)
  heartbeat.unref?.()

  function getClientCount(matchId) {
    return clientsByMatch.get(matchId)?.size ?? 0
  }

  function close() {
    if (closePromise) return closePromise
    closed = true
    clearInterval(heartbeat)
    server.off('upgrade', onUpgrade)
    unsubscribe()

    closePromise = new Promise((resolve) => {
      const forceTimer = setTimeout(() => {
        for (const client of wss.clients) {
          const state = stateByClient.get(client)
          if (state) terminateState(state)
          else client.terminate()
        }
      }, closeGraceMs)
      forceTimer.unref?.()

      wss.close(() => {
        clearTimeout(forceTimer)
        resolve()
      })
      for (const client of wss.clients) {
        const state = stateByClient.get(client)
        if (state) detachState(state)
        try {
          client.close(1001, 'Server shutting down')
        } catch {
          client.terminate()
        }
      }
    })
    return closePromise
  }

  return { close, getClientCount }
}
