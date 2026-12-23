export class ApiError extends Error {
  constructor(message, { status = 0, code = 'request_failed', cause } = {}) {
    super(message, { cause })
    this.name = 'ApiError'
    this.status = status
    this.code = code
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
  const validCycleSummaries = value?.recentCycleSummaries === undefined || (Array.isArray(value.recentCycleSummaries) &&
    value.recentCycleSummaries.every((summary) => typeof summary?.status === 'string' && Number.isSafeInteger(summary.cycle) &&
      typeof summary.result === 'string' && (summary.completedAt === null || (typeof summary.completedAt === 'string' && Number.isFinite(Date.parse(summary.completedAt)))) && Array.isArray(summary.innings) &&
      summary.innings.every((innings) => isScore(innings))))
  const validNextCycleAt = value?.nextCycleAt === undefined || value.nextCycleAt === null ||
    (typeof value.nextCycleAt === 'string' && Number.isFinite(Date.parse(value.nextCycleAt)))
  return Boolean(value && typeof value.id === 'string' && typeof value.status === 'string' && Number.isSafeInteger(value.currentCycle) &&
    Number.isSafeInteger(value.lastSeq) && isTeam(value.teamA) && isTeam(value.teamB) && (value.scoreboard === null || isScore(value.scoreboard)) &&
    validCycleSummaries && validNextCycleAt)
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
  return Boolean(value?.type === 'ball' && value.matchId === matchId && Number.isSafeInteger(value.seq) && value.seq > 0 &&
    Number.isSafeInteger(value.cycle) && Number.isSafeInteger(value.innings) && Number.isSafeInteger(value.over) && Number.isSafeInteger(value.ball) &&
    person(value.batsman) && person(value.nonStriker) && person(value.bowler) && Number.isSafeInteger(value.batRuns) &&
    Number.isSafeInteger(value.extras) && Number.isSafeInteger(value.runs) && typeof value.isLegal === 'boolean' && typeof value.isWicket === 'boolean' &&
    Number.isSafeInteger(value.totalRuns) && Number.isSafeInteger(value.totalWickets) && Number.isSafeInteger(value.legalBalls) && typeof value.committedAt === 'string')
}

export function createApiClient({
  fetchImpl = globalThis.fetch,
  baseUrl = runtimeEnv().VITE_API_BASE_URL ?? '',
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('Fetch API is required')
  const root = trimTrailingSlash(baseUrl)

  async function request(path, { signal } = {}) {
    let response
    try {
      response = await fetchImpl(`${root}${path}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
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
      throw new ApiError(message, { status: response.status, code: body?.code ?? 'http_error' })
    }
    return body
  }

  function requireShape(condition, message) {
    if (!condition) throw new ApiError(message, { code: 'invalid_response' })
  }

  return {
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
  }
}

export function createWebSocketUrl({ matchId, since, baseUrl = runtimeEnv().VITE_WS_BASE_URL ?? '', location = globalThis.location } = {}) {
  if (typeof matchId !== 'string' || !matchId) throw new TypeError('matchId is required')
  if (!Number.isSafeInteger(since) || since < 0) throw new TypeError('since must be a non-negative safe integer')
  const configuredBase = baseUrl || runtimeEnv().VITE_API_BASE_URL || ''
  if (!configuredBase && !location?.origin) throw new TypeError('A browser location or WebSocket base URL is required')
  const endpoint = new URL('/ws', configuredBase ? new URL(configuredBase, location?.origin) : location.origin)
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:'
  endpoint.searchParams.set('matchId', matchId)
  endpoint.searchParams.set('since', String(since))
  return endpoint.toString()
}

export const api = createApiClient()
