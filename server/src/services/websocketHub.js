import { WebSocketServer, WebSocket } from 'ws'
import { logSafeError } from '../logging.js'
import { getPrismaClient } from '../db/client.js'
import { subscribeToBalls } from './ballBus.js'
import { parseSequence } from './sequence.js'

const MATCH_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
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
  closeGraceMs = 500,
  sendFrame = (client, payload, callback) => client.send(payload, callback),
} = {}) {
  if (!server) throw new TypeError('An existing HTTP server is required')

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 * 1024 })
  const clientsByMatch = new Map()
  const lastPublishedSeqByMatch = new Map()
  const matchByClient = new WeakMap()
  let closed = false
  let closePromise

  function detachClient(client) {
    const matchId = matchByClient.get(client)
    if (!matchId) return
    matchByClient.delete(client)
    const clients = clientsByMatch.get(matchId)
    clients?.delete(client)
    if (clients?.size === 0) clientsByMatch.delete(matchId)
  }

  function terminateClient(client) {
    detachClient(client)
    try {
      client.terminate()
    } catch (error) {
      logSafeError('WebSocket client termination failed', error)
    }
  }

  function sendToClient(client, payload) {
    if (client.readyState !== WebSocket.OPEN) return false
    if (client.bufferedAmount > maxBufferedBytes) {
      detachClient(client)
      try {
        client.close(1013, 'Slow consumer')
      } catch {
        client.terminate()
      }
      const timer = setTimeout(() => {
        if (client.readyState !== WebSocket.CLOSED) client.terminate()
      }, closeGraceMs)
      timer.unref?.()
      return false
    }

    try {
      sendFrame(client, payload, (error) => {
        if (!error) return
        logSafeError('WebSocket delivery send failed', error)
        terminateClient(client)
      })
      return true
    } catch (error) {
      logSafeError('WebSocket delivery send failed', error)
      terminateClient(client)
      return false
    }
  }

  function broadcastBall(ball) {
    if (closed || ball?.type !== 'ball' || typeof ball.matchId !== 'string' || !Number.isInteger(ball.seq)) return
    const previousSeq = lastPublishedSeqByMatch.get(ball.matchId)
    if (previousSeq !== undefined && ball.seq <= previousSeq) return
    lastPublishedSeqByMatch.set(ball.matchId, ball.seq)

    const clients = clientsByMatch.get(ball.matchId)
    if (!clients?.size) return

    let payload
    try {
      payload = JSON.stringify(ball)
    } catch (error) {
      logSafeError('WebSocket ball serialization failed', error)
      return
    }

    for (const client of [...clients]) sendToClient(client, payload)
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
        wss.emit('connection', client, request, { ...subscription, headSeq: match.lastSeq })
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

    client.isAlive = true
    matchByClient.set(client, subscription.matchId)
    const clients = clientsByMatch.get(subscription.matchId) ?? new Set()
    clients.add(client)
    clientsByMatch.set(subscription.matchId, clients)

    client.on('pong', () => { client.isAlive = true })
    client.on('close', () => detachClient(client))
    client.on('error', (error) => {
      logSafeError('WebSocket client error', error)
      detachClient(client)
    })
    client.on('message', () => {
      sendToClient(client, JSON.stringify({
        type: 'error',
        code: 'unsupported_message',
        message: 'Select a match with the matchId query parameter.',
      }))
      client.close(1008, 'Unsupported message')
    })

    sendToClient(client, JSON.stringify({
      type: 'subscribed',
      matchId: subscription.matchId,
      since: subscription.since,
      headSeq: subscription.headSeq,
      replay: 'deferred',
    }))
  })

  server.on('upgrade', onUpgrade)
  const unsubscribe = subscribe(broadcastBall)
  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (!client.isAlive) {
        terminateClient(client)
        continue
      }

      client.isAlive = false
      try {
        client.ping()
      } catch (error) {
        logSafeError('WebSocket heartbeat failed', error)
        terminateClient(client)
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
        for (const client of wss.clients) terminateClient(client)
      }, closeGraceMs)
      forceTimer.unref?.()

      wss.close(() => {
        clearTimeout(forceTimer)
        resolve()
      })
      for (const client of wss.clients) {
        try {
          client.close(1001, 'Server shutting down')
        } catch {
          terminateClient(client)
        }
      }
    })
    return closePromise
  }

  return { close, getClientCount }
}
