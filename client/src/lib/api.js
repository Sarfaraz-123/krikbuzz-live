export class ApiError extends Error {
  constructor(message, { status = 0, code = 'request_failed', cause, retryAfterSeconds = null } = {}) {
    super(message, { cause })
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.retryAfterSeconds = retryAfterSeconds
  }
}

function runtimeEnv() {
  return import.meta.env ?? {}
}

function trimTrailingSlash(value) {
  return value.replace(/\/+$/, '')
}

function isTeam(value) {
  return Boolean(value && (typeof value.id === 'number' || typeof value.id === 'string') && typeof value.name === 'string' && typeof value.code === 'string')
}

function isScore(value, { requireCycle = true } = {}) {
  return Boolean(value && Number.isSafeInteger(value.id) && (Number.isSafeInteger(value.cycle) || (!requireCycle && value.cycle === undefined)) &&
    Number.isSafeInteger(value.number) && typeof value.status === 'string' &&
    Number.isSafeInteger(value.runs) && Number.isSafeInteger(value.wickets) && Number.isSafeInteger(value.legalBalls) &&
    typeof value.overs === 'string' && typeof value.runRate === 'number' && (value.target === null || Number.isSafeInteger(value.target)) &&
    (value.result === null || typeof value.result === 'string') && isTeam(value.battingTeam) && isTeam(value.bowlingTeam))
}

function isMatch(value) {
  const validInningsSummaries = value?.inningsSummaries === undefined || (Array.isArray(value.inningsSummaries) &&
    value.inningsSummaries.length <= 40 && value.inningsSummaries.every((summary) => summary?.matchId === value.id &&
      Number.isSafeInteger(summary.cycle) && summary.cycle > 0 && Number.isSafeInteger(summary.innings) && [1, 2].includes(summary.innings) &&
      Array.isArray(summary.highlights) && summary.highlights.length === 3 && summary.highlights.every((highlight) => typeof highlight === 'string' && highlight.length > 0 && highlight.length <= 240) &&
      ['ai', 'fallback'].includes(summary.source) && (summary.source === 'ai' ? summary.fallbackReason === null : typeof summary.fallbackReason === 'string') &&
      typeof summary.generatedAt === 'string' && Number.isFinite(Date.parse(summary.generatedAt))))
  const validCycleSummaries = value?.recentCycleSummaries === undefined || (Array.isArray(value.recentCycleSummaries) &&
    value.recentCycleSummaries.every((summary) => typeof summary?.status === 'string' && Number.isSafeInteger(summary.cycle) &&
      typeof summary.result === 'string' && (summary.completedAt === null || (typeof summary.completedAt === 'string' && Number.isFinite(Date.parse(summary.completedAt)))) && Array.isArray(summary.innings) &&
      summary.innings.every((innings) => isScore(innings))))
  const validNextCycleAt = value?.nextCycleAt === undefined || value.nextCycleAt === null ||
    (typeof value.nextCycleAt === 'string' && Number.isFinite(Date.parse(value.nextCycleAt)))
  return Boolean(value && typeof value.id === 'string' && typeof value.status === 'string' && Number.isSafeInteger(value.currentCycle) &&
    Number.isSafeInteger(value.lastSeq) && isTeam(value.teamA) && isTeam(value.teamB) && (value.scoreboard === null || isScore(value.scoreboard)) &&
    validCycleSummaries && validInningsSummaries && validNextCycleAt)
}

function isPlayer(value) {
  return Boolean(value && value.player && (typeof value.player.id === 'number' || typeof value.player.id === 'string') && typeof value.player.name === 'string')
}

function isBattingRow(value) {
  return Boolean(isPlayer(value) && Number.isSafeInteger(value.runs) && Number.isSafeInteger(value.ballsFaced) && Number.isSafeInteger(value.fours) &&
    Number.isSafeInteger(value.sixes) && Number.isSafeInteger(value.dismissals) && typeof value.strikeRate === 'number')
}

function isBowlingRow(value) {
  return Boolean(isPlayer(value) && typeof value.overs === 'string' && Number.isSafeInteger(value.legalBalls) && Number.isSafeInteger(value.runsConceded) &&
    Number.isSafeInteger(value.wickets) && typeof value.economy === 'number')
}

function isBallEvent(value, matchId) {
  const person = (candidate) => candidate && (typeof candidate.id === 'number' || typeof candidate.id === 'string') && typeof candidate.name === 'string'
  const commentaryValid = value?.commentary === undefined || value.commentary === null
    ? (value?.commentarySource === undefined || value.commentarySource === null) &&
      (value?.commentaryFallbackReason === undefined || value.commentaryFallbackReason === null) &&
      (value?.commentaryGeneratedAt === undefined || value.commentaryGeneratedAt === null)
    : typeof value.commentary === 'string' && value.commentary.length > 0 && value.commentary.length <= 180 &&
      ['ai', 'fallback'].includes(value.commentarySource) &&
      (value.commentaryFallbackReason === null || typeof value.commentaryFallbackReason === 'string') &&
      typeof value.commentaryGeneratedAt === 'string' && Number.isFinite(Date.parse(value.commentaryGeneratedAt))
  return Boolean(value?.type === 'ball' && value.matchId === matchId && Number.isSafeInteger(value.seq) && value.seq > 0 &&
    Number.isSafeInteger(value.cycle) && Number.isSafeInteger(value.innings) && Number.isSafeInteger(value.over) && Number.isSafeInteger(value.ball) &&
    person(value.batsman) && person(value.nonStriker) && person(value.bowler) && Number.isSafeInteger(value.batRuns) &&
    Number.isSafeInteger(value.extras) && Number.isSafeInteger(value.runs) && typeof value.isLegal === 'boolean' && typeof value.isWicket === 'boolean' &&
    Number.isSafeInteger(value.totalRuns) && Number.isSafeInteger(value.totalWickets) && Number.isSafeInteger(value.legalBalls) &&
    typeof value.committedAt === 'string' && commentaryValid)
}

export function createApiClient({
  fetchImpl = globalThis.fetch,
  baseUrl = runtimeEnv().VITE_API_BASE_URL ?? '',
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('Fetch API is required')
  const root = trimTrailingSlash(baseUrl)

  async function request(path, { signal, method = 'GET', token, body: requestBody, messageKey } = {}) {
    let response
    try {
      const headers = { Accept: 'application/json' }
      if (requestBody !== undefined) headers['Content-Type'] = 'application/json'
      if (messageKey) headers['Idempotency-Key'] = messageKey
      if (token) headers.Authorization = `Bearer ${token}`
      response = await fetchImpl(`${root}${path}`, {
        method,
        headers,
        ...(requestBody === undefined ? {} : { body: JSON.stringify(requestBody) }),
        signal,
      })
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      throw new ApiError('The match service could not be reached.', { code: 'backend_unavailable', cause: error })
    }

    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new ApiError('The match service returned an invalid response.', {
        status: response.status,
        code: 'invalid_response',
        cause: error,
      })
    }

    if (!response.ok) {
      const message = typeof body?.error === 'string' ? body.error : `Request failed with HTTP ${response.status}.`
      const retryAfterValue = response.headers?.get?.('retry-after')
      const retryAfterSeconds = retryAfterValue === null || retryAfterValue === undefined
        ? null
        : Number.isFinite(Number(retryAfterValue)) ? Math.max(1, Number(retryAfterValue)) : null
      throw new ApiError(message, { status: response.status, code: body?.code ?? 'http_error', retryAfterSeconds })
    }
    return body
  }

  function requireShape(condition, message) {
    if (!condition) throw new ApiError(message, { code: 'invalid_response' })
  }

  function isAuthResult(value) {
    return Boolean(value && typeof value.token === 'string' && value.token.length > 0 &&
      Number.isSafeInteger(value.user?.id) && typeof value.user.name === 'string' &&
      (value.user.role === 'fan' || value.user.role === 'admin'))
  }

  function isPrediction(value) {
    return Boolean(value && Number.isSafeInteger(value.id) && Number.isSafeInteger(value.innings) &&
      Number.isSafeInteger(value.cycle) && Number.isSafeInteger(value.over) &&
      ['0-5', '6-10', '11+'].includes(value.bucket) && ['pending', 'settled'].includes(value.status) &&
      Number.isSafeInteger(value.points) &&
      (value.actual === null || (value.actual && Number.isSafeInteger(value.actual.runs) && ['0-5', '6-10', '11+'].includes(value.actual.bucket))) &&
      typeof value.createdAt === 'string' && (value.settledAt === null || typeof value.settledAt === 'string'))
  }

  function isLeaderboardRow(value) {
    return Boolean(value && Number.isSafeInteger(value.rank) && Number.isSafeInteger(value.user?.id) &&
      typeof value.user.name === 'string' && Number.isSafeInteger(value.points) &&
      Number.isSafeInteger(value.predictions))
  }

  function isChatMessage(value, matchId) {
    return Boolean(value && Number.isSafeInteger(value.id) && value.id > 0 && value.matchId === matchId &&
      (value.publicationId === undefined || (Number.isSafeInteger(value.publicationId) && value.publicationId > 0)) &&
      typeof value.text === 'string' && value.text.length > 0 && value.text.length <= 500 &&
      typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt)) &&
      ['pending', 'approved', 'rejected'].includes(value.moderationStatus) &&
      Number.isSafeInteger(value.user?.id) && typeof value.user.name === 'string')
  }

  return {
    async login(credentials, options) {
      const body = await request('/api/auth/login', { ...options, method: 'POST', body: credentials })
      requireShape(isAuthResult(body), 'The login response is malformed.')
      return body
    },
    async signup(credentials, options) {
      const body = await request('/api/auth/signup', { ...options, method: 'POST', body: credentials })
      requireShape(isAuthResult(body), 'The sign-up response is malformed.')
      return body
    },
    async health(options) {
      const body = await request('/api/health', options)
      requireShape(body?.status === 'ok', 'The health endpoint returned an unexpected response.')
      return body
    },
    async getMatches(options) {
      const body = await request('/api/matches', options)
      requireShape(Array.isArray(body?.matches) && body.matches.every(isMatch), 'The match list response is malformed.')
      return body.matches
    },
    async getMatch(id, options) {
      const body = await request(`/api/matches/${encodeURIComponent(id)}`, options)
      requireShape(isMatch(body) && body.id === id && Array.isArray(body.innings) && body.innings.every((innings) => isScore(innings)), 'The match response is malformed.')
      return body
    },
    async getScorecard(id, options) {
      const body = await request(`/api/matches/${encodeURIComponent(id)}/scorecard`, options)
      requireShape(body?.matchId === id && typeof body.status === 'string' && Number.isSafeInteger(body.cycle) && Number.isSafeInteger(body.lastSeq) &&
        Array.isArray(body.innings) && body.innings.every((innings) => isScore(innings, { requireCycle: false }) && Array.isArray(innings.batting) &&
          innings.batting.every(isBattingRow) && Array.isArray(innings.bowling) && innings.bowling.every(isBowlingRow)), 'The scorecard response is malformed.')
      return body
    },
    async getBalls(id, since, options) {
      if (!Number.isSafeInteger(since) || since < 0) throw new TypeError('since must be a non-negative safe integer')
      const body = await request(`/api/matches/${encodeURIComponent(id)}/balls?since=${since}`, options)
      requireShape(Array.isArray(body?.balls), 'The delivery history response is malformed.')
      for (let index = 0; index < body.balls.length; index += 1) {
        const event = body.balls[index]
        if (!isBallEvent(event, id) || event.seq <= since || (index > 0 && body.balls[index - 1].seq >= event.seq)) {
          throw new ApiError('The delivery history response is not strictly ordered.', { code: 'invalid_response' })
        }
      }
      return body.balls
    },
    async submitPrediction(id, prediction, token, options = {}) {
      if (typeof token !== 'string' || !token) throw new TypeError('A bearer token is required to submit a prediction')
      const body = await request(`/api/matches/${encodeURIComponent(id)}/predictions`, {
        ...options, method: 'POST', token, body: prediction,
      })
      requireShape(body?.prediction && Number.isSafeInteger(body.prediction.id) &&
        body.prediction.innings === prediction.innings && body.prediction.over === prediction.over &&
        body.prediction.bucket === prediction.bucket && Number.isSafeInteger(body.prediction.points) &&
        typeof body.prediction.settled === 'boolean', 'The prediction submission response is malformed.')
      return body.prediction
    },
    async getPredictions(id, token, options) {
      if (typeof token !== 'string' || !token) throw new TypeError('A bearer token is required to read prediction history')
      const body = await request(`/api/matches/${encodeURIComponent(id)}/predictions`, { ...options, token })
      requireShape(Array.isArray(body?.predictions) && body.predictions.every(isPrediction), 'The prediction history response is malformed.')
      return body.predictions
    },
    async getLeaderboard(id, options) {
      const body = await request(`/api/matches/${encodeURIComponent(id)}/leaderboard`, options)
      requireShape(body?.matchId === id && Array.isArray(body.leaderboard) && body.leaderboard.every(isLeaderboardRow), 'The leaderboard response is malformed.')
      return body.leaderboard
    },
    async askMatch(id, question, options = {}) {
      if (typeof question !== 'string' || question.trim().length < 3 || question.trim().length > 300) {
        throw new TypeError('Question must contain 3 to 300 characters')
      }
      const body = await request(`/api/matches/${encodeURIComponent(id)}/ask`, {
        ...options, method: 'POST', body: { question: question.trim() },
      })
      requireShape(typeof body?.answer === 'string' && body.answer.length > 0 && body.answer.length <= 4_000,
        'The Ask the Match response is malformed.')
      return body.answer
    },
    async getChatMessages(id, { limit = 50, beforeId, afterId, published = false, signal } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (beforeId !== undefined && afterId !== undefined)) {
        throw new TypeError('Chat pagination parameters are invalid')
      }
      const query = new URLSearchParams({ limit: String(limit) })
      if (beforeId !== undefined) query.set('beforeId', String(beforeId))
      if (published) query.set('order', 'published')
      if (afterId !== undefined) query.set('afterId', String(afterId))
      const body = await request(`/api/matches/${encodeURIComponent(id)}/chat?${query}`, { signal })
      requireShape(body?.matchId === id && Array.isArray(body.messages) && body.messages.every((message) => isChatMessage(message, id)) &&
        body.messages.every((message) => message.moderationStatus === 'approved') &&
        typeof body.hasMore === 'boolean' && (body.nextBeforeId === null || Number.isSafeInteger(body.nextBeforeId)) &&
        (body.nextAfterId === null || Number.isSafeInteger(body.nextAfterId)), 'The chat history response is malformed.')
      const position = message => published ? message.publicationId : message.id
      requireShape(body.messages.every(m => Number.isSafeInteger(position(m)) && position(m) > 0), 'Invalid chat cursor.')
      for (let index = 1; index < body.messages.length; index += 1) {
        requireShape(position(body.messages[index - 1]) < position(body.messages[index]), 'Chat messages must be strictly ordered.')
      }
      return body
    },
    async getChatStatus(id, ids, token, { signal } = {}) {
      if (!token || !ids.length || ids.length > 50 || !ids.every(n => Number.isSafeInteger(n) && n > 0)) throw new TypeError('Invalid status request')
      const query = new URLSearchParams({ ids: ids.join(',') })
      const body = await request(`/api/matches/${encodeURIComponent(id)}/chat/status?${query}`, { token, signal })
      requireShape(body?.matchId === id && Array.isArray(body.messages) && body.messages.every(m =>
        ids.includes(m.id) && ['approved', 'pending', 'rejected'].includes(m.moderationStatus)), 'Invalid status response.')
      return body.messages
    },
    async sendChatMessage(id, text, token, options = {}) {
      if (typeof token !== 'string' || !token) throw new TypeError('A bearer token is required to send a chat message')
      const body = await request(`/api/matches/${encodeURIComponent(id)}/chat`, {
        ...options, method: 'POST', token, body: { text },
      })
      requireShape(isChatMessage(body?.message, id), 'The sent chat message response is malformed.')
      return body.message
    },
    async getPendingChatMessages(id, token, { limit = 50, beforeId, signal } = {}) {
      if (typeof token !== 'string' || !token) throw new TypeError('A bearer token is required to review chat messages')
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (beforeId !== undefined && (!Number.isSafeInteger(beforeId) || beforeId < 1))) {
        throw new TypeError('Moderation pagination parameters are invalid')
      }
      const query = new URLSearchParams({ limit: String(limit) })
      if (beforeId !== undefined) query.set('beforeId', String(beforeId))
      const body = await request(`/api/matches/${encodeURIComponent(id)}/chat/moderation?${query}`, { token, signal })
      requireShape(body?.matchId === id && Array.isArray(body.messages) && body.messages.every((message) =>
        isChatMessage(message, id) && message.moderationStatus === 'pending') && typeof body.hasMore === 'boolean' &&
        (body.nextBeforeId === null || Number.isSafeInteger(body.nextBeforeId)), 'The pending chat response is malformed.')
      for (let index = 1; index < body.messages.length; index += 1) {
        requireShape(body.messages[index - 1].id < body.messages[index].id, 'Pending chat messages must be strictly ordered.')
      }
      return body
    },
    async moderateChatMessage(id, messageId, action, token, options = {}) {
      if (typeof token !== 'string' || !token) throw new TypeError('A bearer token is required to moderate chat')
      if (!Number.isSafeInteger(messageId) || messageId < 1 || !['approve', 'reject'].includes(action)) {
        throw new TypeError('Chat moderation request is invalid')
      }
      const body = await request(`/api/matches/${encodeURIComponent(id)}/chat/${messageId}/moderation`, {
        ...options, method: 'PATCH', token, body: { action },
      })
      const expected = action === 'approve' ? 'approved' : 'rejected'
      requireShape(isChatMessage(body?.message, id) && body.message.id === messageId && body.message.moderationStatus === expected,
        'The moderation response is malformed.')
      return body.message
    },
  }
}

export function createWebSocketUrl({ matchId, since, commentarySince = 0, baseUrl = runtimeEnv().VITE_WS_BASE_URL ?? '', location = globalThis.location } = {}) {
  if (typeof matchId !== 'string' || !matchId) throw new TypeError('matchId is required')
  if (!Number.isSafeInteger(since) || since < 0) throw new TypeError('since must be a non-negative safe integer')
  if (!Number.isSafeInteger(commentarySince) || commentarySince < 0) throw new TypeError('commentarySince must be a non-negative safe integer')
  const configuredBase = baseUrl || runtimeEnv().VITE_API_BASE_URL || ''
  if (!configuredBase && !location?.origin) throw new TypeError('A browser location or WebSocket base URL is required')
  const endpoint = new URL('/ws', configuredBase ? new URL(configuredBase, location?.origin) : location.origin)
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new TypeError('Invalid WebSocket service origin')
  }
  endpoint.protocol = ['https:', 'wss:'].includes(endpoint.protocol) ? 'wss:' : 'ws:'
  if (location?.origin?.startsWith('https:') && endpoint.protocol !== 'wss:') {
    throw new TypeError('HTTPS pages require secure WebSockets')
  }
  endpoint.searchParams.set('matchId', matchId)
  endpoint.searchParams.set('since', String(since))
  endpoint.searchParams.set('commentarySince', String(commentarySince))
  return endpoint.toString()
}

export const api = createApiClient()
