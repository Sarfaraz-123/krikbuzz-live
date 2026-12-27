import { describe, expect, it, vi } from 'vitest'
import { ApiError, createApiClient, createWebSocketUrl } from './api.js'
import { matchDetailFixtures, scorecardFixtures } from '../data/fixtures.js'

function response(body, { ok = true, status = 200, json = true, retryAfter = null } = {}) {
  return {
    ok,
    status,
    headers: { get: (name) => name.toLowerCase() === 'retry-after' ? retryAfter : null },
    json: json ? async () => body : async () => { throw new SyntaxError('bad json') },
  }
}

function team(id, name, code) { return { id, name, code } }
function match(id = 'demo') {
  return { id, status: 'live', currentCycle: 1, lastSeq: 7, teamA: team(1, 'India', 'IND'), teamB: team(2, 'Australia', 'AUS'), scoreboard: null, innings: [] }
}
function ball(seq) {
  return {
    type: 'ball', matchId: 'demo', seq, cycle: 1, innings: 1, over: 1, ball: seq,
    batsman: { id: 1, name: 'Batter' }, nonStriker: { id: 2, name: 'Partner' }, bowler: { id: 3, name: 'Bowler' },
    batRuns: 0, extras: 0, extraType: null, runs: 0, isLegal: true, isWicket: false,
    totalRuns: 0, totalWickets: 0, legalBalls: seq, committedAt: new Date(1_700_000_000_000 + seq).toISOString(),
  }
}

describe('frontend API client', () => {
  it('calls the health, matches, detail, scorecard, and ordered ball-history contracts', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(response({ status: 'ok' }))
      .mockResolvedValueOnce(response({ matches: [match()] }))
      .mockResolvedValueOnce(response(match()))
      .mockResolvedValueOnce(response({ matchId: 'demo', status: 'live', cycle: 1, lastSeq: 6, innings: [] }))
      .mockResolvedValueOnce(response({ balls: [ball(7)] }))
    const client = createApiClient({ fetchImpl, baseUrl: '' })
    const signal = new AbortController().signal

    await client.health({ signal })
    await expect(client.getMatches()).resolves.toEqual([match()])
    await client.getMatch('demo')
    await client.getScorecard('demo')
    await expect(client.getBalls('demo', 6)).resolves.toEqual([ball(7)])

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      '/api/health', '/api/matches', '/api/matches/demo', '/api/matches/demo/scorecard', '/api/matches/demo/balls?since=6',
    ])
    expect(fetchImpl.mock.calls[0][1].signal).toBe(signal)
  })

  it('rejects malformed and unordered API responses', async () => {
    const client = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response({ matches: [{ id: 'demo' }] })) })
    await expect(client.getMatches()).rejects.toMatchObject({ code: 'invalid_response' })
    const orderedClient = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response({ balls: [
      ball(2),
      ball(1),
    ] })) })
    await expect(orderedClient.getBalls('demo', 0)).rejects.toThrow('strictly ordered')
  })

  it('preserves HTTP errors, invalid JSON, and backend-unavailable errors', async () => {
    const missing = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response({ error: 'Match not found' }, { ok: false, status: 404 })) })
    await expect(missing.getMatch('missing')).rejects.toMatchObject({ status: 404, message: 'Match not found' })

    const malformed = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response(null, { json: false })) })
    await expect(malformed.getMatches()).rejects.toBeInstanceOf(ApiError)

    const unavailable = createApiClient({ fetchImpl: vi.fn().mockRejectedValue(new TypeError('offline')) })
    await expect(unavailable.getMatches()).rejects.toMatchObject({ code: 'backend_unavailable' })
  })

  it('uses bearer authentication for predictions and validates history and leaderboard responses', async () => {
    const prediction = {
      id: 41, innings: 1, cycle: 3, over: 4, bucket: '6-10', status: 'settled',
      actual: { runs: 7, bucket: '6-10' }, points: 10,
      createdAt: new Date(1_700_000_000_000).toISOString(), settledAt: new Date(1_700_000_001_000).toISOString(),
    }
    const entry = { rank: 1, user: { id: 7, name: 'Fan' }, points: 10, predictions: 1 }
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(response({ token: 'jwt-test', user: { id: 7, name: 'Fan', role: 'fan' } }))
      .mockResolvedValueOnce(response({ prediction: { id: 42, innings: 1, over: 4, bucket: '6-10', points: 0, settled: false } }, { status: 201 }))
      .mockResolvedValueOnce(response({ predictions: [prediction] }))
      .mockResolvedValueOnce(response({ matchId: 'demo', leaderboard: [entry] }))
    const client = createApiClient({ fetchImpl })
    const auth = await client.login({ email: 'fan@example.com', password: 'password' })
    await expect(client.submitPrediction('demo', { innings: 1, over: 4, bucket: '6-10' }, auth.token)).resolves.toMatchObject({ id: 42, settled: false })
    await expect(client.getPredictions('demo', auth.token)).resolves.toEqual([prediction])
    await expect(client.getLeaderboard('demo')).resolves.toEqual([entry])
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      '/api/auth/login', '/api/matches/demo/predictions', '/api/matches/demo/predictions', '/api/matches/demo/leaderboard',
    ])
    expect(fetchImpl.mock.calls[1][1].headers.Authorization).toBe('Bearer jwt-test')
    expect(fetchImpl.mock.calls[1][1].body).toBe(JSON.stringify({ innings: 1, over: 4, bucket: '6-10' }))
  })

  it('uses the publication cursor, authenticated private status and the same key on retries', async () => {
    const row = { id: 10, publicationId: 15, matchId: 'demo', text: 'Six!', moderationStatus: 'approved',
      createdAt: new Date().toISOString(), user: { id: 7, name: 'Fan' } }
    const messages = [row, { ...row, id: 2, publicationId: 16 }]
    const status = { id: 2, moderationStatus: 'approved' }
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(response({ matchId: 'demo', messages, hasMore: false, nextAfterId: null, nextBeforeId: null }))
      .mockResolvedValueOnce(response({ matchId: 'demo', messages: [status] }))
      .mockResolvedValueOnce(response({ matchId: 'demo', messages: [{ ...status, id: 3 }] }))
      .mockResolvedValue(response({ message: row }, { status: 201 }))
    const client = createApiClient({ fetchImpl })
    await expect(client.getChatMessages('demo', { published: true, afterId: 14 })).resolves.toMatchObject({ messages })
    expect(fetchImpl.mock.calls[0][0]).toBe('/api/matches/demo/chat?limit=50&order=published&afterId=14')
    await expect(client.getChatStatus('demo', [2], 'jwt-test')).resolves.toEqual([status])
    const [path, request] = fetchImpl.mock.calls[1]
    expect(path).toBe('/api/matches/demo/chat/status?ids=2')
    expect(request.headers.Authorization).toBe('Bearer jwt-test')
    await expect(client.getChatStatus('demo', [2], 'jwt-test')).rejects.toThrow('Invalid status response')
    const messageKey = crypto.randomUUID()
    for (let n = 3; n <= 4; n++) {
      await client.sendChatMessage('demo', row.text, 'jwt-test', { messageKey })
      expect(fetchImpl.mock.calls[n][1].headers['Idempotency-Key']).toBe(messageKey)
    }
  })

  it('loads ordered bounded chat history and posts a fan message with bearer authentication', async () => {
    const messages = [
      { id: 8, matchId: 'demo', text: 'What a shot!', moderationStatus: 'approved', createdAt: new Date(1_700_000_000_008).toISOString(), user: { id: 7, name: 'Fan' } },
      { id: 9, matchId: 'demo', text: 'Great over', moderationStatus: 'approved', createdAt: new Date(1_700_000_000_009).toISOString(), user: { id: 8, name: 'Another fan' } },
    ]
    const pending = { ...messages[1], moderationStatus: 'pending' }
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(response({ matchId: 'demo', messages, hasMore: true, nextBeforeId: 8, nextAfterId: null }))
      .mockResolvedValueOnce(response({ matchId: 'demo', messages: [messages[1]], hasMore: true, nextBeforeId: null, nextAfterId: 9 }))
      .mockResolvedValueOnce(response({ message: pending }, { status: 201 }))
      .mockResolvedValueOnce(response({ matchId: 'demo', messages: [pending], hasMore: false, nextBeforeId: null }))
      .mockResolvedValueOnce(response({ message: messages[1] }))
    const client = createApiClient({ fetchImpl })
    await expect(client.getChatMessages('demo', { limit: 2 })).resolves.toMatchObject({ messages, hasMore: true })
    await expect(client.getChatMessages('demo', { afterId: 8, limit: 1 })).resolves.toMatchObject({ nextAfterId: 9 })
    await expect(client.sendChatMessage('demo', 'Great over', 'jwt-test')).resolves.toEqual(pending)
    await expect(client.getPendingChatMessages('demo', 'jwt-test')).resolves.toMatchObject({ messages: [pending] })
    await expect(client.moderateChatMessage('demo', 9, 'approve', 'jwt-test')).resolves.toEqual(messages[1])

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      '/api/matches/demo/chat?limit=2', '/api/matches/demo/chat?limit=1&afterId=8', '/api/matches/demo/chat',
      '/api/matches/demo/chat/moderation?limit=50', '/api/matches/demo/chat/9/moderation',
    ])
    expect(fetchImpl.mock.calls[2][1].headers.Authorization).toBe('Bearer jwt-test')
    expect(fetchImpl.mock.calls[2][1].body).toBe(JSON.stringify({ text: 'Great over' }))
    expect(fetchImpl.mock.calls[4][1].headers.Authorization).toBe('Bearer jwt-test')
    expect(fetchImpl.mock.calls[4][1].body).toBe(JSON.stringify({ action: 'approve' }))
    expect(fetchImpl.mock.calls[4][1].method).toBe('PATCH')
  })

  it('posts a bounded Ask the Match question and validates the answer contract', async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(response({ answer: 'India are 42/1 after 5.0 overs.' }))
    const client = createApiClient({ fetchImpl, baseUrl: 'https://api.example' })
    const controller = new AbortController()
    await expect(client.askMatch('demo', '  What is the current score? ', { signal: controller.signal }))
      .resolves.toBe('India are 42/1 after 5.0 overs.')
    expect(fetchImpl).toHaveBeenCalledWith('https://api.example/api/matches/demo/ask', expect.objectContaining({
      method: 'POST', signal: controller.signal, body: JSON.stringify({ question: 'What is the current score?' }),
    }))
    await expect(client.askMatch('demo', 'x')).rejects.toThrow('3 to 300 characters')

    const completeFigures = 'Bowler (India): O 4.0, R 20, W 2, ECO 5.00. '.repeat(12)
    const completeFiguresClient = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response({ answer: completeFigures })) })
    await expect(completeFiguresClient.askMatch('demo', 'Show the bowling figures')).resolves.toBe(completeFigures)

    const malformed = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response({ answer: ['not text'] })) })
    await expect(malformed.askMatch('demo', 'What is the score?')).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('exposes the server Retry-After value for chat rate-limit feedback', async () => {
    const client = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response(
      { error: 'You are sending messages too quickly.' }, { ok: false, status: 429, retryAfter: '7' },
    )) })
    await expect(client.sendChatMessage('demo', 'Hello', 'jwt-test')).rejects.toMatchObject({ status: 429, retryAfterSeconds: 7 })
  })

  it('builds same-origin development and HTTPS production socket URLs without secrets', () => {
    expect(createWebSocketUrl({ matchId: 'demo', since: 3, location: { origin: 'https://fans.example' }, baseUrl: 'wss://stream.example' }))
      .toBe('wss://stream.example/ws?matchId=demo&since=3&commentarySince=0')
    expect(createWebSocketUrl({ matchId: 'demo', since: 1, location: { origin: 'https://fans.example' }, baseUrl: '' }))
      .toBe('wss://fans.example/ws?matchId=demo&since=1&commentarySince=0')
    expect(() => createWebSocketUrl({ matchId: 'demo', since: 3, location: { origin: 'https://fans.example' }, baseUrl: 'ws://stream.example' }))
      .toThrow(/secure/)
    expect(createWebSocketUrl({ matchId: 'demo', since: 8, location: { origin: 'http://localhost:5173' }, baseUrl: '' }))
      .toBe('ws://localhost:5173/ws?matchId=demo&since=8&commentarySince=0')
    expect(createWebSocketUrl({ matchId: 'demo', since: 9, location: { origin: 'https://app.example' }, baseUrl: 'https://api.example' }))
      .toBe('wss://api.example/ws?matchId=demo&since=9&commentarySince=0')
    expect(createWebSocketUrl({ matchId: 'demo', since: 9, commentarySince: 3, location: { origin: 'https://app.example' }, baseUrl: 'https://api.example' }))
      .toBe('wss://api.example/ws?matchId=demo&since=9&commentarySince=3')
  })

  it('uses a configured production API origin without hardcoding a local host', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response({ status: 'ok' }))
    const client = createApiClient({ fetchImpl, baseUrl: 'https://api.krikbuzz.example/' })
    await client.health()
    expect(fetchImpl).toHaveBeenCalledWith('https://api.krikbuzz.example/api/health', expect.any(Object))
  })

  it('accepts the real scorecard contract where cycle is on the response, not each innings row', async () => {
    const fixture = structuredClone(scorecardFixtures.get('demo'))
    const client = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response(fixture)) })
    await expect(client.getScorecard('demo')).resolves.toEqual(fixture)
  })

  it('accepts persisted lifecycle metadata and rejects malformed prior-cycle summaries', async () => {
    const completed = matchDetailFixtures.get('demo-classic')
    const detail = {
      ...completed,
      nextCycleAt: '2026-12-22T18:45:02.000Z',
      recentCycleSummaries: [{
        cycle: 0,
        status: 'completed',
        result: 'India won by 17 runs',
        completedAt: '2026-12-22T18:45:00.000Z',
        innings: completed.innings,
      }],
    }
    const validClient = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response(detail)) })
    await expect(validClient.getMatch('demo-classic')).resolves.toEqual(detail)

    const legacySummaryClient = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response({
      ...detail,
      recentCycleSummaries: [{ ...detail.recentCycleSummaries[0], completedAt: null }],
    })) })
    await expect(legacySummaryClient.getMatch('demo-classic')).resolves.toMatchObject({
      recentCycleSummaries: [{ completedAt: null }],
    })

    const invalidClient = createApiClient({ fetchImpl: vi.fn().mockResolvedValue(response({
      ...detail,
      recentCycleSummaries: [{ ...detail.recentCycleSummaries[0], innings: [{ number: 1 }] }],
    })) })
    await expect(invalidClient.getMatch('demo-classic')).rejects.toMatchObject({ code: 'invalid_response' })
  })
})
