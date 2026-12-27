import { WebSocketServer, WebSocket } from 'ws'
import { logSafeError } from '../logging.js'
import { getPrismaClient } from '../db/client.js'
import { serializeBallEvent } from './ballEvent.js'
import { subscribeToBalls, subscribeToMatchEvents } from './ballBus.js'
import { parseSequence } from './sequence.js'
import { browserOrigins, permitsOrigin } from '../middleware/origins.js'
import { logDiagnostic, monotonicNow, monotonicNs, safeErrorCategory } from '../diagnostics.js'

const MATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const REPLAY_BATCH_SIZE = 100
const REPLAY_CACHE_EVENTS = 1_000
const SYNC_CHAT_EVENT_LIMIT = 1_000
const COMMENTARY_REPLAY_LIMIT = 100
const INNINGS_SUMMARY_REPLAY_LIMIT = 40

function validInningsSummary(event) {
  return event?.type === 'innings_summary' && typeof event.matchId === 'string' &&
    Number.isSafeInteger(event.cycle) && event.cycle > 0 && Number.isSafeInteger(event.innings) && [1, 2].includes(event.innings) &&
    Array.isArray(event.highlights) && event.highlights.length === 3 &&
    event.highlights.every((highlight) => typeof highlight === 'string' && highlight.trim().length > 0 && highlight.length <= 240) &&
    ['ai', 'fallback'].includes(event.source) &&
    (event.source === 'ai' ? event.fallbackReason === null : typeof event.fallbackReason === 'string') &&
    typeof event.generatedAt === 'string' && Number.isFinite(Date.parse(event.generatedAt))
}

function controlEventKey(event) {
  return event.type === 'innings_summary' ? `${event.type}:${event.cycle}:${event.innings}` : event.type
}

function rejectUpgrade(socket, status, message) {
  if (socket.destroyed) return
  const body = JSON.stringify({ error: message })
  const statusText = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 503: 'Service Unavailable' }[status]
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
    if (key !== 'matchId' && key !== 'since' && key !== 'commentarySince') {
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

  const commentarySinceValues = url.searchParams.getAll('commentarySince')
  if (commentarySinceValues.length > 1) {
    return { error: { status: 400, message: 'commentarySince may be provided only once' } }
  }
  let commentarySince = null
  if (commentarySinceValues.length === 1) {
    try {
      commentarySince = parseSequence(commentarySinceValues[0])
    } catch {
      return { error: { status: 400, message: 'commentarySince must be a non-negative integer' } }
    }
  }

  return { matchId: matchIds[0], since, commentarySince }
}

export function createWebSocketHub({
  server,
  prismaProvider = getPrismaClient,
  isReady = () => true,
  isFollowing = () => false,
  subscribe = subscribeToBalls,
  subscribeEvents = subscribeToMatchEvents,
  heartbeatIntervalMs = 30_000,
  maxBufferedBytes = 256 * 1024,
  maxReplayBufferBytes = 256 * 1024,
  maxReplayBufferEvents = 1_000,
  closeGraceMs = 500,
  sendFrame = (client, payload, callback) => client.send(payload, callback),
} = {}) {
  if (!server) throw new TypeError('An existing HTTP server is required')
  const origins = browserOrigins()

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 * 1024 })
  const clientsByMatch = new Map()
  const stateByClient = new WeakMap()
  const matchHeads = new Map()
  const headReads = new Map()
  const recentEvents = new Map()
  let closed = false
  let closePromise

  function detachState(state, reason = 'disconnected') {
    if (state.closed) return
    state.closed = true
    state.phase = 'closed'
    state.buffer.clear()
    state.bufferedBytes = 0
    state.chatEvents.length = 0
    stateByClient.delete(state.client)
    const clients = clientsByMatch.get(state.matchId)
    clients?.delete(state)
    if (clients?.size === 0) clientsByMatch.delete(state.matchId)
    logDiagnostic({
      event: 'websocket.client_cleanup',
      matchId: state.matchId,
      connectedClients: clientsByMatch.get(state.matchId)?.size ?? 0,
      reason,
    })
  }

  function rememberCommittedEvent(event, payload) {
    const head = matchHeads.get(event.matchId)
    if (head && event.seq <= head.lastSeq) return
    if (!head || event.seq > head.lastSeq) matchHeads.set(event.matchId, { id: event.matchId, lastSeq: event.seq })
    const history = recentEvents.get(event.matchId) ?? []
    history.push({ event, payload })
    if (history.length > REPLAY_CACHE_EVENTS) history.splice(0, history.length - REPLAY_CACHE_EVENTS)
    recentEvents.set(event.matchId, history)
  }

  async function readMatchHead(matchId) {
    const cached = matchHeads.get(matchId)
    if (cached && !isFollowing()) return cached
    let pending = headReads.get(matchId)
    if (!pending) {
      pending = prismaProvider().match.findUnique({
        where: { id: matchId },
        select: { id: true, lastSeq: true },
      }).then((match) => {
        if (!match) return null
        const observed = matchHeads.get(matchId)
        const latest = { id: match.id, lastSeq: Math.max(match.lastSeq, observed?.lastSeq ?? 0) }
        matchHeads.set(matchId, latest)
        return latest
      }).finally(() => headReads.delete(matchId))
      headReads.set(matchId, pending)
    }
    return pending
  }

  function cachedReplay(matchId, since, headSeq) {
    if (since === headSeq) return []
    const history = recentEvents.get(matchId)
    if (!history?.length || history[0].event.seq > since + 1 || history.at(-1).event.seq < headSeq) return null
    const replay = history.filter(({ event }) => event.seq > since && event.seq <= headSeq)
    if (replay.length !== headSeq - since || replay[0]?.event.seq !== since + 1 || replay.at(-1)?.event.seq !== headSeq) return null
    return replay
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
    const startedAt = monotonicNow()
    const startedAtNs = monotonicNs()
    let payload
    try {
      payload = JSON.stringify(event)
    } catch (error) {
      logSafeError('WebSocket ball serialization failed', error)
      return
    }

    const clients = clientsByMatch.get(event.matchId)
    rememberCommittedEvent(event, payload)
    if (!clients?.size) {
      logDiagnostic({
        event: 'websocket.broadcast', matchId: event.matchId, seq: event.seq, cycle: event.cycle,
        innings: event.innings, connectedClients: 0, recipients: 0,
        broadcastStartedAtNs: startedAtNs, broadcastCompletedAtNs: monotonicNs(),
        durationMs: Number((monotonicNow() - startedAt).toFixed(2)),
      })
      return
    }
    let recipients = 0
    for (const state of clients) {
      if (state.phase === 'live') {
        if (event.seq <= state.lastSentSeq) continue
        if (event.seq !== state.lastSentSeq + 1) {
          sendErrorAndClose(state, 'sequence_gap', 'A delivery sequence is missing; reconnect from the last processed sequence.', 1011, {
            expectedSeq: state.lastSentSeq + 1,
            receivedSeq: event.seq,
          })
          continue
        }
        if (sendFrameToClient(state, payload)) {
          state.lastSentSeq = event.seq
          recipients += 1
        }
        continue
      }
      if (state.phase === 'syncing' && !state.closed) {
        addBufferedEvent(state, event, payload)
        if (!state.closed) recipients += 1
      }
    }
    logDiagnostic({
      event: 'websocket.broadcast', matchId: event.matchId, seq: event.seq, cycle: event.cycle,
      innings: event.innings, connectedClients: clients.size, recipients,
      broadcastStartedAtNs: startedAtNs, broadcastCompletedAtNs: monotonicNs(),
      durationMs: Number((monotonicNow() - startedAt).toFixed(2)),
    })
  }

  function broadcastMatchEvent(event) {
    if (closed || !event || typeof event.matchId !== 'string' || typeof event.type !== 'string') return
    if (event.type === 'commentary_update') {
      const item = event.commentary
      if (!Number.isSafeInteger(event.seq) || event.seq < 1 || !item || typeof item.text !== 'string' ||
        !['ai', 'fallback'].includes(item.source) || typeof item.generatedAt !== 'string') return
      const clients = clientsByMatch.get(event.matchId)
      if (!clients?.size) return
      const payload = JSON.stringify(event)
      for (const state of clients) sendFrameToClient(state, payload)
      return
    }
    if (event.type === 'innings_summary' && !validInningsSummary(event)) return
    if (event.type === 'chat_message' &&
        (event.message?.matchId !== event.matchId || event.message?.moderationStatus !== 'approved')) return
    const clients = clientsByMatch.get(event.matchId)
    if (!clients?.size) return
    let payload
    try {
      payload = JSON.stringify(event)
    } catch (error) {
      logSafeError('WebSocket match event serialization failed', error)
      return
    }
    for (const state of clients) {
      if (state.phase === 'live') sendFrameToClient(state, payload)
      else if (state.phase === 'syncing' && !state.closed) {
        if (event.type === 'chat_message') {
          const bytes = Buffer.byteLength(payload)
          if (state.chatEvents.length + 1 > SYNC_CHAT_EVENT_LIMIT || state.chatBufferedBytes + bytes > maxReplayBufferBytes) {
            sendErrorAndClose(state, 'chat_recovery_required', 'Chat history must be recovered over HTTP after synchronization.', 1013)
            continue
          }
          state.chatEvents.push(payload)
          state.chatBufferedBytes += bytes
        } else {
          // Lifecycle snapshots such as leaderboard updates are coalescible.
          state.controlEvents.set(controlEventKey(event), payload)
        }
      }
    }
  }

  function serializeCommentaryUpdate(row) {
    if (typeof row.commentary !== 'string' || !row.commentary || !['ai', 'fallback'].includes(row.commentarySource)) return null
    const generatedAt = row.commentaryGeneratedAt instanceof Date
      ? row.commentaryGeneratedAt.toISOString()
      : new Date(row.commentaryGeneratedAt).toISOString()
    return {
      type: 'commentary_update',
      matchId: row.matchId,
      seq: row.seq,
      cycle: row.cycle,
      innings: row.innings?.number ?? row.innings,
      over: row.overNumber,
      ball: row.ballNumber,
      commentary: {
        text: row.commentary,
        source: row.commentarySource,
        fallbackReason: row.commentaryFallbackReason ?? null,
        generatedAt,
      },
    }
  }

  async function replayCommentary(state) {
    if (state.closed || state.headSeq == null) return
    try {
      const rows = await prismaProvider().ball.findMany({
        where: {
          matchId: state.matchId,
          seq: { gt: state.commentarySince, lte: state.headSeq },
          commentary: { not: null },
          commentarySource: { not: null },
          commentaryGeneratedAt: { not: null },
        },
        orderBy: { seq: 'desc' },
        take: COMMENTARY_REPLAY_LIMIT,
        select: {
          matchId: true, seq: true, cycle: true, overNumber: true, ballNumber: true,
          commentary: true, commentarySource: true, commentaryFallbackReason: true,
          commentaryGeneratedAt: true, innings: { select: { number: true } },
        },
      })
      if (state.closed) return
      for (const row of rows.reverse()) {
        const frame = serializeCommentaryUpdate(row)
        if (frame && !sendFrameToClient(state, JSON.stringify(frame))) return
      }
    } catch (error) {
      if (state.closed) return
      logSafeError('WebSocket commentary replay failed', error)
      sendFrameToClient(state, JSON.stringify({
        type: 'commentary_sync_error',
        matchId: state.matchId,
        message: 'Stored commentary could not be recovered. Refresh recent delivery history to retry.',
      }))
    }
  }

  function serializeInningsSummary(row) {
    const frame = {
      type: 'innings_summary',
      matchId: row.matchId,
      cycle: row.cycle,
      innings: row.inningsNumber,
      highlights: row.highlights,
      source: row.source,
      fallbackReason: row.fallbackReason ?? null,
      generatedAt: row.generatedAt instanceof Date ? row.generatedAt.toISOString() : new Date(row.generatedAt).toISOString(),
    }
    return validInningsSummary(frame) ? frame : null
  }

  async function replayInningsSummaries(state) {
    if (state.closed || state.headSeq == null || !prismaProvider().inningsSummary) return
    try {
      const rows = await prismaProvider().inningsSummary.findMany({
        where: { matchId: state.matchId },
        orderBy: [{ cycle: 'desc' }, { inningsNumber: 'desc' }],
        take: INNINGS_SUMMARY_REPLAY_LIMIT,
      })
      if (state.closed) return
      for (const row of rows.reverse()) {
        const frame = serializeInningsSummary(row)
        if (frame && !sendFrameToClient(state, JSON.stringify(frame))) return
      }
    } catch (error) {
      if (state.closed) return
      logSafeError('WebSocket innings summary replay failed', error)
      sendFrameToClient(state, JSON.stringify({
        type: 'innings_summary_sync_error',
        matchId: state.matchId,
        message: 'Stored innings summaries could not be recovered. Refresh match details to retry.',
      }))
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
    const cached = cachedReplay(state.matchId, cursor, headSeq)
    if (cached !== null) {
      for (const { event, payload } of cached) {
        if (state.closed) return false
        const expectedSeq = state.lastSentSeq + 1
        if (event.seq !== expectedSeq) {
          sendErrorAndClose(state, 'sequence_gap', 'A delivery sequence is missing; reconnect from the last processed sequence.', 1011, {
            expectedSeq,
            receivedSeq: event.seq,
            headSeq,
          })
          return false
        }
        if (!await sendFrameWithBackpressure(state, payload)) return false
        state.lastSentSeq = event.seq
        cursor = event.seq
        state.replayEvents += 1
      }
      return !state.closed && cursor === headSeq
    }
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
      state.replayBatchCount += 1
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
        state.replayEvents += 1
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
        const controlEvents = [...state.controlEvents.values()]
        state.controlEvents.clear()
        for (const payload of controlEvents) {
          if (!sendFrameToClient(state, payload)) return false
        }
        const chatEvents = state.chatEvents.splice(0)
        state.chatBufferedBytes = 0
        for (const payload of chatEvents) {
          if (!sendFrameToClient(state, payload)) return false
        }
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
    const replayStartedAt = monotonicNow()
    try {
      // The subscription is already registered and buffering before this
      // repeatable-read query establishes the replay high-water mark.
      // One SELECT establishes the replay high-water mark atomically; an
      // interactive transaction here only added a second round trip/commit.
      const match = await readMatchHead(state.matchId)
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
      void replayCommentary(state)
      void replayInningsSummaries(state)
      logDiagnostic({
        event: 'websocket.replay_complete', matchId: state.matchId, since: state.since,
        headSeq: state.lastSentSeq, count: state.replayEvents ?? 0,
        batchSize: REPLAY_BATCH_SIZE, replayBatchCount: state.replayBatchCount ?? 0,
        replayDurationMs: Number((monotonicNow() - replayStartedAt).toFixed(2)),
      })
    } catch (error) {
      if (state.closed) return
      logSafeError('WebSocket replay failed', error)
      logDiagnostic({
        event: 'websocket.replay_failed', matchId: state.matchId,
        since: state.since, prismaCode: typeof error?.code === 'string' ? error.code : null,
        errorCategory: safeErrorCategory(error) ?? 'replay_error',
        replayDurationMs: Number((monotonicNow() - replayStartedAt).toFixed(2)),
      })
      sendErrorAndClose(state, 'replay_failed', 'Replay failed; reconnect from the last processed sequence.')
    }
  }

  function onUpgrade(request, socket, head) {
    if (!permitsOrigin(origins, request.headers.origin)) {
      rejectUpgrade(socket, 403, 'Origin not allowed')
      return
    }
    if (!isReady()) {
      rejectUpgrade(socket, 503, 'Service starting')
      return
    }
    const subscription = parseSubscription(request.url ?? '')
    if (subscription.error) {
      rejectUpgrade(socket, subscription.error.status, subscription.error.message)
      return
    }

    void (async () => {
      let match
      try {
        match = await readMatchHead(subscription.matchId)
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
      if (subscription.commentarySince != null && subscription.commentarySince > match.lastSeq) {
        rejectUpgrade(socket, 400, 'commentarySince cannot be ahead of the current match sequence')
        return
      }
      if (socket.destroyed) return

      wss.handleUpgrade(request, socket, head, (client) => {
        wss.emit('connection', client, request, {
          ...subscription,
          commentarySince: subscription.commentarySince ?? Math.max(0, match.lastSeq - 49),
        })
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
      commentarySince: subscription.commentarySince,
      lastSentSeq: subscription.since,
      headSeq: null,
      phase: 'syncing',
      buffer: new Map(),
      bufferedBytes: 0,
      controlEvents: new Map(),
      chatEvents: [],
      chatBufferedBytes: 0,
      closed: false,
      replayEvents: 0,
      replayBatchCount: 0,
    }
    stateByClient.set(client, state)
    const clients = clientsByMatch.get(state.matchId) ?? new Set()
    clients.add(state)
    clientsByMatch.set(state.matchId, clients)
    logDiagnostic({
      event: 'websocket.client_connected', matchId: state.matchId, since: state.since,
      connectedClients: clients.size,
    })

    client.isAlive = true
    client.on('pong', () => { client.isAlive = true })
    client.on('close', () => detachState(state, 'peer_close'))
    client.on('error', (error) => {
      logSafeError('WebSocket client error', error)
      detachState(state, 'client_error')
    })
    client.on('message', () => {
      sendErrorAndClose(state, 'unsupported_message', 'Select a match with the matchId query parameter.', 1008)
    })

    void synchronizeClient(state)
  })

  server.on('upgrade', onUpgrade)
  const unsubscribe = subscribe(broadcastBall)
  const unsubscribeEvents = subscribeEvents(broadcastMatchEvent)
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
    unsubscribeEvents()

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

  return { close, getClientCount, broadcastBall, broadcastMatchEvent, serializeCommentaryUpdate, serializeInningsSummary }
}
