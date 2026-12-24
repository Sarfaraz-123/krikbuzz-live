const PERMANENT_ERROR_CODES = new Set(['invalid_cursor', 'match_not_found', 'unsupported_message'])
const CLIENT_RECOVERY_CLOSE_CODE = 4001
const defaultTimers = {
  setTimeout: (...args) => globalThis.setTimeout(...args),
  clearTimeout: (timer) => globalThis.clearTimeout(timer),
  random: () => Math.random(),
}

function validCursor(cursor) {
  return Number.isSafeInteger(cursor) && cursor >= 0
}

function defaultSocketUrl(matchId, since, commentarySince = 0) {
  const pageUrl = globalThis.location?.href ?? 'http://localhost/'
  const endpoint = new URL('/ws', pageUrl)
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:'
  endpoint.searchParams.set('matchId', matchId)
  endpoint.searchParams.set('since', String(since))
  endpoint.searchParams.set('commentarySince', String(commentarySince))
  return endpoint.toString()
}

function parseFrame(data) {
  if (typeof data !== 'string') throw new TypeError('WebSocket frame must be JSON text')
  return JSON.parse(data)
}

export class MatchConnection {
  constructor({
    matchId,
    since = 0,
    commentarySince = 0,
    url,
    urlFactory = defaultSocketUrl,
    WebSocketImpl = globalThis.WebSocket,
    onBall = () => {},
    onMessage = () => {},
    onError = () => {},
    onStateChange = () => {},
    timers = {},
    baseDelayMs = 500,
    maxDelayMs = 30_000,
    maxRetries = 8,
  }) {
    if (typeof matchId !== 'string' || !matchId) throw new TypeError('matchId is required')
    if (!validCursor(since)) throw new TypeError('since must be a non-negative safe integer')
    if (typeof WebSocketImpl !== 'function') throw new TypeError('A browser-compatible WebSocket constructor is required')

    this.matchId = matchId
    this.cursor = since
    this.commentarySince = commentarySince
    this.url = url
    this.urlFactory = urlFactory
    this.WebSocketImpl = WebSocketImpl
    this.onBall = onBall
    this.onMessage = onMessage
    this.onError = onError
    this.onStateChange = onStateChange
    this.timers = { ...defaultTimers, ...timers }
    this.baseDelayMs = baseDelayMs
    this.maxDelayMs = maxDelayMs
    this.maxRetries = maxRetries
    this.state = 'disconnected'
    this.socket = null
    this.socketHandlers = null
    this.retryTimer = null
    this.retryCount = 0
    this.running = false
    this.permanentFailure = false
    this.messageQueue = Promise.resolve()
    this.lifecycleEpoch = 0
    this.replayHeadSeq = null
  }

  snapshot() {
    return { matchId: this.matchId, cursor: this.cursor, state: this.state }
  }

  setState(state) {
    if (this.state === state) return
    this.state = state
    try {
      this.onStateChange(this.snapshot())
    } catch (error) {
      this.reportError(error)
    }
  }

  reportError(error) {
    try {
      this.onError(error)
    } catch {
      // Reporting errors must not break sequence processing or reconnect cleanup.
    }
  }

  makeUrl() {
    const commentarySince = typeof this.commentarySince === 'function' ? this.commentarySince() : this.commentarySince
    if (!validCursor(commentarySince)) throw new TypeError('commentarySince must be a non-negative safe integer')
    if (this.url) {
      const endpoint = new URL(this.url)
      endpoint.searchParams.set('matchId', this.matchId)
      endpoint.searchParams.set('since', String(this.cursor))
      endpoint.searchParams.set('commentarySince', String(commentarySince))
      return endpoint.toString()
    }
    return this.urlFactory(this.matchId, this.cursor, commentarySince)
  }

  start() {
    if (this.running && (this.socket || this.retryTimer !== null)) return this
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.running = true
    this.permanentFailure = false
    this.retryCount = 0
    this.openSocket(false)
    return this
  }

  openSocket(isRetry) {
    if (!this.running || this.permanentFailure) return
    this.replayHeadSeq = null
    this.setState(isRetry ? 'reconnecting' : 'connecting')

    let socket
    try {
      socket = new this.WebSocketImpl(this.makeUrl())
    } catch (error) {
      this.reportError(error)
      this.scheduleReconnect()
      return
    }

    this.socket = socket
    const requestedCursor = this.cursor
    const lifecycleEpoch = this.lifecycleEpoch
    const isCurrent = () => this.socket === socket && this.running
    const handleOpen = () => {
      if (!isCurrent()) return
    }
    const handleMessage = (event) => {
      if (!isCurrent()) return
      this.messageQueue = this.messageQueue
        .then(() => this.processFrame(socket, event.data, requestedCursor, lifecycleEpoch))
        .catch((error) => {
          if (!isCurrent()) return
          this.reportError(error)
          this.requestRecovery(socket, 'message_processing_failed')
        })
    }
    const handleClose = (event) => {
      if (!isCurrent()) return
      this.detachSocket(socket)
      if (!this.running) return
      if (this.permanentFailure || event.code === 1000) {
        this.running = false
        this.setState('disconnected')
        return
      }
      this.scheduleReconnect()
    }
    const handleError = () => {
      if (isCurrent()) this.reportError(new Error('WebSocket transport error'))
    }

    this.socketHandlers = { handleOpen, handleMessage, handleClose, handleError }
    socket.addEventListener('open', handleOpen)
    socket.addEventListener('message', handleMessage)
    socket.addEventListener('close', handleClose)
    socket.addEventListener('error', handleError)
  }

  detachSocket(socket) {
    if (this.socket !== socket) return
    const handlers = this.socketHandlers
    if (handlers) {
      socket.removeEventListener('open', handlers.handleOpen)
      socket.removeEventListener('message', handlers.handleMessage)
      socket.removeEventListener('close', handlers.handleClose)
      socket.removeEventListener('error', handlers.handleError)
    }
    this.socketHandlers = null
    this.socket = null
  }

  async processFrame(socket, data, requestedCursor, lifecycleEpoch) {
    if (this.socket !== socket || !this.running) return
    const frame = parseFrame(data)
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') {
      throw new TypeError('Unknown WebSocket message format')
    }

    if (frame.type === 'subscribed') {
      if (frame.matchId !== this.matchId || frame.since !== requestedCursor || frame.replay !== 'in_progress') {
        throw new Error('Subscription acknowledgement did not match the requested cursor')
      }
      if (!validCursor(frame.headSeq) || frame.headSeq < this.cursor || frame.headSeq < requestedCursor) {
        this.permanentFailure = true
        this.reportError(new Error('Server returned an invalid replay boundary'))
        socket.close(1008, 'Invalid replay boundary')
        return
      }
      this.replayHeadSeq = frame.headSeq
      this.setState('synchronizing')
      this.onMessage(frame)
      return
    }

    if (frame.type === 'ball') {
      if (frame.matchId !== this.matchId || !validCursor(frame.seq) || frame.seq < 1) {
        throw new Error('Delivery event did not match this match connection')
      }
      if (frame.seq <= this.cursor) return
      if (frame.seq !== this.cursor + 1) {
        this.reportError(new Error(`Delivery sequence gap: expected ${this.cursor + 1}, received ${frame.seq}`))
        this.requestRecovery(socket, 'sequence_gap')
        return
      }

      // The cursor moves only after the caller has successfully applied the ball.
      await this.onBall(frame, {
        isReplay: this.replayHeadSeq !== null && frame.seq <= this.replayHeadSeq,
        headSeq: this.replayHeadSeq,
      })
      if (lifecycleEpoch !== this.lifecycleEpoch) return
      if (frame.seq === this.cursor + 1) this.cursor = frame.seq
      else if (frame.seq > this.cursor) throw new Error('Applied delivery no longer follows the current cursor')
      if (this.socket !== socket || !this.running) return
      this.onMessage(frame)
      return
    }

    if (frame.type === 'sync_complete') {
      if (frame.matchId !== this.matchId || !validCursor(frame.lastSeq)) {
        throw new Error('Synchronization completion did not match this match connection')
      }
      if (frame.lastSeq !== this.cursor) {
        this.reportError(new Error(`Server completed at sequence ${frame.lastSeq}; client processed ${this.cursor}`))
        if (frame.lastSeq > this.cursor) this.requestRecovery(socket, 'sync_sequence_gap')
        else {
          this.permanentFailure = true
          socket.close(1008, 'Stale synchronization boundary')
        }
        return
      }
      this.retryCount = 0
      this.setState('connected')
      this.onMessage(frame)
      return
    }

    if (frame.type === 'leaderboard_update') {
      if (frame.matchId !== this.matchId || !validCursor(frame.lastSeq) || !Array.isArray(frame.leaderboard)) {
        throw new Error('Leaderboard update did not match this match connection')
      }
      // Ranking frames are independent of delivery replay and never advance the
      // match-wide ball cursor. Forward for a later view without disrupting the
      // live scoreboard connection today.
      this.onMessage(frame)
      return
    }

    if (frame.type === 'commentary_update') {
      const item = frame.commentary
      if (frame.matchId !== this.matchId || !validCursor(frame.seq) || frame.seq < 1 ||
        !validCursor(frame.cycle) || frame.cycle < 1 || !validCursor(frame.innings) || frame.innings < 1 ||
        !validCursor(frame.over) || frame.over < 1 || !validCursor(frame.ball) || frame.ball < 1 ||
        typeof item?.text !== 'string' || item.text.trim().length < 1 || item.text.length > 180 ||
        !['ai', 'fallback'].includes(item.source) ||
        (item.source === 'ai' ? item.fallbackReason !== null : typeof item.fallbackReason !== 'string') ||
        typeof item.generatedAt !== 'string' || !Number.isFinite(Date.parse(item.generatedAt))) {
        throw new Error('Commentary update did not match this match connection')
      }
      // Commentary uses the delivery sequence only as a target key. It never
      // changes the ordered delivery stream cursor.
      this.onMessage(frame)
      return
    }

    if (frame.type === 'commentary_sync_error') {
      if (frame.matchId !== this.matchId || typeof frame.message !== 'string') {
        throw new Error('Commentary recovery error did not match this match connection')
      }
      this.onMessage(frame)
      return
    }

    if (frame.type === 'chat_message') {
      const message = frame.message
      if (message?.moderationStatus === 'pending' || message?.moderationStatus === 'rejected') return
      if (frame.matchId !== this.matchId || message?.matchId !== this.matchId || !validCursor(message?.id) || message.id < 1 ||
        typeof message.text !== 'string' || message.text.length < 1 || message.text.length > 500 ||
        message.moderationStatus !== 'approved' ||
        !validCursor(message.user?.id) || typeof message.user?.name !== 'string' ||
        typeof message.createdAt !== 'string' || !Number.isFinite(Date.parse(message.createdAt))) {
        throw new Error('Chat update did not match this match connection')
      }
      // Chat has its own persisted message-id cursor and does not participate
      // in the sequence-numbered delivery stream.
      this.onMessage(frame)
      return
    }

    if (frame.type === 'error') {
      const error = new Error(frame.message || 'WebSocket server error')
      error.code = frame.code
      this.reportError(error)
      if (PERMANENT_ERROR_CODES.has(frame.code)) {
        this.permanentFailure = true
        socket.close(frame.code === 'match_not_found' ? 4404 : 1008, frame.code)
      }
      if (frame.code === 'sequence_gap') this.requestRecovery(socket, frame.code)
      this.onMessage(frame)
      return
    }

    throw new Error(`Unsupported WebSocket frame type: ${frame.type}`)
  }

  requestRecovery(socket, reason) {
    if (this.socket !== socket || socket.readyState >= 2) return
    try {
      socket.close(CLIENT_RECOVERY_CLOSE_CODE, reason.slice(0, 120))
    } catch (error) {
      this.reportError(error)
      this.detachSocket(socket)
      this.scheduleReconnect()
    }
  }

  scheduleReconnect() {
    if (!this.running || this.permanentFailure || this.retryTimer !== null) return
    if (this.retryCount >= this.maxRetries) {
      this.running = false
      this.setState('disconnected')
      return
    }

    const ceiling = Math.min(this.maxDelayMs, this.baseDelayMs * (2 ** this.retryCount))
    const randomValue = Math.max(0, Math.min(0.999999999, this.timers.random()))
    const delay = Math.floor(randomValue * ceiling)
    this.retryCount += 1
    this.setState('reconnecting')
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null
      this.openSocket(true)
    }, delay)
  }

  resetCursor(since = 0) {
    if (!validCursor(since)) throw new TypeError('since must be a non-negative safe integer')
    this.stop()
    this.cursor = since
    this.retryCount = 0
    this.permanentFailure = false
    return this.snapshot()
  }

  stop() {
    this.lifecycleEpoch += 1
    this.running = false
    this.permanentFailure = false
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.socket) {
      const socket = this.socket
      this.detachSocket(socket)
      if (socket.readyState < 2) socket.close(1000, 'Client stopped')
    }
    this.setState('disconnected')
  }
}

export function createMatchConnection(options) {
  return new MatchConnection(options)
}

