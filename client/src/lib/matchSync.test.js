import { describe, expect, it, vi } from 'vitest'
import { MatchSyncSession } from './matchSync.js'
import { saveCachedScorecard } from './scorecardCache.js'

function makeMatch(lastSeq = 10, { cycle = 1, number = 2, runs = 10, wickets = 1, legalBalls = 6 } = {}) {
  const india = { id: 1, name: 'India', code: 'IND' }
  const australia = { id: 2, name: 'Australia', code: 'AUS' }
  const current = {
    id: cycle * 10 + number,
    cycle,
    number,
    status: 'live',
    battingTeam: australia,
    bowlingTeam: india,
    runs,
    wickets,
    legalBalls,
    overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
    runRate: legalBalls ? Number(((runs * 6) / legalBalls).toFixed(2)) : 0,
    target: 20,
    result: null,
  }
  return {
    id: 'demo',
    status: 'live',
    currentCycle: cycle,
    lastSeq,
    teamA: india,
    teamB: australia,
    scoreboard: current,
    innings: [current],
  }
}

function makeScorecard(lastSeq = 10, { cycle = 1, number = 2, runs = 10, wickets = 1, legalBalls = 6 } = {}) {
  const india = { id: 1, name: 'India', code: 'IND' }
  const australia = { id: 2, name: 'Australia', code: 'AUS' }
  return {
    matchId: 'demo',
    status: 'live',
    cycle,
    lastSeq,
    innings: [{
      id: cycle * 10 + number,
      number,
      status: 'live',
      battingTeam: australia,
      bowlingTeam: india,
      runs,
      wickets,
      legalBalls,
      overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
      runRate: legalBalls ? Number(((runs * 6) / legalBalls).toFixed(2)) : 0,
      target: 20,
      result: null,
      batting: [{ player: { id: 14, name: 'Steve Smith' }, runs: 5, ballsFaced: 4, fours: 1, sixes: 0, dismissals: 0, strikeRate: 125 }],
      bowling: [{ player: { id: 8, name: 'Jasprit Bumrah' }, overs: '1.0', legalBalls: 6, runsConceded: 8, wickets: 1, economy: 8 }],
    }],
  }
}

function event(seq, values = {}) {
  const batRuns = values.batRuns ?? 1
  const extras = values.extras ?? 0
  return {
    type: 'ball',
    matchId: 'demo',
    seq,
    cycle: values.cycle ?? 1,
    innings: values.innings ?? 2,
    over: values.over ?? 2,
    ball: values.ball ?? seq,
    batsman: { id: 14, name: 'Steve Smith' },
    nonStriker: { id: 13, name: 'Travis Head' },
    bowler: { id: 8, name: 'Jasprit Bumrah' },
    batRuns,
    extras,
    extraType: values.extraType ?? null,
    runs: batRuns + extras,
    isLegal: values.isLegal ?? true,
    isWicket: values.isWicket ?? false,
    totalRuns: values.totalRuns ?? 10 + seq - 10,
    totalWickets: values.totalWickets ?? 1,
    legalBalls: values.legalBalls ?? 6 + seq - 10,
    committedAt: new Date(1_700_000_000_000 + seq).toISOString(),
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function createHarness({ match = makeMatch(), scorecard = makeScorecard(), getBalls = async () => [] } = {}) {
  let latestMatch = match
  let latestScorecard = scorecard
  const calls = []
  const api = {
    getMatch: vi.fn(async () => structuredClone(latestMatch)),
    getScorecard: vi.fn(async () => structuredClone(latestScorecard)),
    getBalls: vi.fn(getBalls),
  }
  const connections = []
  const connectionFactory = (options) => {
    const connection = {
      options,
      started: false,
      stopped: false,
      start() { this.started = true },
      stop() { this.stopped = true },
      resetCursor(since) { this.since = since },
      ball: (delivery, deliveryInfo) => options.onBall(delivery, deliveryInfo),
      frame: (message) => options.onMessage(message),
      state: (state) => options.onStateChange({ state }),
    }
    connections.push(connection)
    calls.push(options.since)
    return connection
  }
  const session = new MatchSyncSession({ matchId: 'demo', api, webSocketUrl: (id, since, commentarySince) => `ws://test/ws?matchId=${id}&since=${since}&commentarySince=${commentarySince}`, connectionFactory })
  return {
    session,
    api,
    connections,
    calls,
    setSnapshots(nextMatch, nextScorecard) { latestMatch = nextMatch; latestScorecard = nextScorecard },
  }
}

async function waitFor(predicate) {
  for (let index = 0; index < 30; index += 1) {
    if (predicate()) return
    await Promise.resolve()
  }
  expect(predicate()).toBe(true)
}

describe('match REST and WebSocket synchronization', () => {
  it('loads the saved public scorecard offline and replays missed balls after reconnect', async () => {
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const values = new Map()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
      },
    })
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } })
    try {
      const cachedAt = '2026-12-27T12:00:00.000Z'
      saveCachedScorecard(makeMatch(), makeScorecard(), cachedAt)
      const harness = createHarness({ match: makeMatch(12), scorecard: makeScorecard(12) })
      harness.session.start()
      expect(harness.session.getSnapshot()).toMatchObject({
        status: 'disconnected',
        match: { lastSeq: 10 },
        scorecard: { lastSeq: 10 },
        cacheUpdatedAt: cachedAt,
      })
      expect(harness.api.getMatch).not.toHaveBeenCalled()

      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } })
      await harness.session.retry()
      await waitFor(() => harness.connections.length === 1)
      expect(harness.calls[0]).toBe(10)

      await harness.connections[0].ball(event(11, { totalRuns: 11, legalBalls: 7 }), { isReplay: true })
      expect(harness.session.getSnapshot().streamCursor).toBe(11)
      expect(harness.session.getSnapshot().balls.at(-1).seq).toBe(11)
      harness.session.stop()
    } finally {
      if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage)
      else delete globalThis.localStorage
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
      else delete globalThis.navigator
    }
  })

  it('applies and deduplicates innings summary events without advancing the ball cursor', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    const frame = {
      type: 'innings_summary', matchId: 'demo', cycle: 1, innings: 1,
      highlights: ['India scored 168/8.', 'Asha Batter led with 50 runs.', 'Ravi Bowler took 3 wickets.'],
      source: 'ai', fallbackReason: null, generatedAt: '2026-12-24T12:00:00.000Z',
    }
    harness.connections[0].frame(frame)
    harness.connections[0].frame(frame)

    const state = harness.session.getSnapshot()
    expect(state.inningsSummaries).toEqual([frame])
    expect(state.match.inningsSummaries).toEqual([frame])
    expect(state.streamCursor).toBe(10)
    harness.session.stop()
  })

  it('recovers summary replay failures from the authoritative match snapshot without disturbing the ball cursor', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    const summary = {
      type: 'innings_summary', matchId: 'demo', cycle: 1, innings: 1,
      highlights: ['India finished on 10/1.', 'Asha Batter made 8 runs.', 'The innings included one four.'],
      source: 'fallback', fallbackReason: 'restart_recovery', generatedAt: '2026-12-24T12:00:00.000Z',
    }
    const snapshot = makeMatch()
    snapshot.inningsSummaries = [summary]
    harness.setSnapshots(snapshot, makeScorecard())

    harness.connections[0].frame({ type: 'innings_summary_sync_error', matchId: 'demo', message: 'Stored summaries could not be recovered.' })
    await waitFor(() => harness.session.getSnapshot().inningsSummaries.length === 1)

    expect(harness.session.getSnapshot().inningsSummaries).toEqual([summary])
    expect(harness.session.getSnapshot().streamCursor).toBe(10)
    harness.session.stop()
  })

  it('shows pending commentary only for a new live delivery and clears it on the persisted update', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    const live = event(11)
    await harness.connections[0].ball(live, { isReplay: false, headSeq: 10 })

    expect(harness.session.getSnapshot().balls.at(-1)).toMatchObject({ seq: 11, commentaryPending: true })

    harness.connections[0].frame({
      type: 'commentary_update', matchId: 'demo', seq: 11, cycle: 1, innings: 2, over: 2, ball: 11,
      commentary: { text: 'Steve Smith scores a single off Jasprit Bumrah.', source: 'ai', fallbackReason: null, generatedAt: '2026-12-24T12:00:00.000Z' },
    })

    expect(harness.session.getSnapshot().balls.at(-1)).toMatchObject({
      seq: 11, commentaryPending: false, commentarySource: 'ai',
    })
    harness.session.stop()
  })

  it('connects from the lower independent snapshot watermark and applies only newer events to each view', async () => {
    const harness = createHarness({ match: makeMatch(10, { runs: 12 }), scorecard: makeScorecard(8, { runs: 10 }) })
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    expect(harness.calls[0]).toBe(8)

    await harness.connections[0].ball(event(9, { totalRuns: 11, legalBalls: 7 }))
    await harness.connections[0].ball(event(10, { totalRuns: 12, legalBalls: 8 }))
    expect(harness.session.getSnapshot().match.scoreboard.runs).toBe(12)
    expect(harness.session.getSnapshot().scorecard.innings[0].runs).toBe(12)

    await harness.connections[0].ball(event(11, { totalRuns: 13, legalBalls: 9 }))
    const state = harness.session.getSnapshot()
    expect(state.match.scoreboard.runs).toBe(13)
    expect(state.scorecard.innings[0].runs).toBe(13)
    expect(state.streamCursor).toBe(11)
    expect(state.matchWatermark).toBe(11)
    expect(state.scorecardWatermark).toBe(11)
    harness.session.stop()
  })

  it('updates authoritative totals and scorecard statistics for wides, no-balls, wickets, and legal-ball notation', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)

    await harness.connections[0].ball(event(11, { batRuns: 0, extras: 1, extraType: 'wide', isLegal: false, totalRuns: 11, legalBalls: 6 }))
    await harness.connections[0].ball(event(12, { batRuns: 4, extras: 1, extraType: 'no_ball', isLegal: false, totalRuns: 16, legalBalls: 6 }))
    await harness.connections[0].ball(event(13, { batRuns: 0, isWicket: true, totalRuns: 16, totalWickets: 2, legalBalls: 7 }))

    const state = harness.session.getSnapshot()
    const innings = state.scorecard.innings[0]
    expect(state.match.scoreboard).toMatchObject({ runs: 16, wickets: 2, legalBalls: 7, overs: '1.1', runRate: 13.71 })
    expect(innings.batting[0]).toMatchObject({ runs: 9, ballsFaced: 6, fours: 2, dismissals: 1, strikeRate: 150 })
    expect(innings.bowling[0]).toMatchObject({ legalBalls: 7, overs: '1.1', runsConceded: 14, wickets: 2, economy: 12 })
    harness.session.stop()
  })

  it('merges initial history and a live delivery arriving while history is pending without duplicates', async () => {
    const pendingHistory = deferred()
    const harness = createHarness({ getBalls: () => pendingHistory.promise })
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    const live = event(11, { totalRuns: 11, legalBalls: 7 })
    await harness.connections[0].ball(live)
    pendingHistory.resolve([live])
    await waitFor(() => harness.session.getSnapshot().balls.length === 1)
    expect(harness.session.getSnapshot().balls).toEqual([live])
    expect(harness.api.getBalls).toHaveBeenCalledWith('demo', 0, expect.objectContaining({ signal: expect.anything() }))
    harness.session.stop()
  })

  it('applies delayed commentary to the matching delivery without changing the ball cursor', async () => {
    const history = deferred()
    const harness = createHarness({ getBalls: () => history.promise })
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    const update = {
      type: 'commentary_update', matchId: 'demo', seq: 10, cycle: 1, innings: 2, over: 2, ball: 10,
      commentary: { text: 'A single.', source: 'ai', fallbackReason: null, generatedAt: '2026-12-24T12:00:00.000Z' },
    }
    harness.connections[0].frame(update)
    harness.connections[0].frame(update)
    expect(harness.session.getSnapshot().streamCursor).toBe(10)
    expect(harness.connections[0].options.commentarySince()).toBe(0)

    history.resolve([event(10)])
    await waitFor(() => harness.session.getSnapshot().balls[0]?.commentary === 'A single.')

    expect(harness.session.getSnapshot().balls).toMatchObject([{
      seq: 10, commentary: 'A single.', commentarySource: 'ai', commentaryFallbackReason: null,
    }])
    expect(harness.session.getSnapshot().streamCursor).toBe(10)
    harness.session.stop()
  })

  it('merges out-of-order commentary updates across innings and cycles by delivery identity', async () => {
    const historyRows = [
      event(10, { cycle: 1, innings: 2, over: 1, ball: 1 }),
      event(11, { cycle: 2, innings: 1, over: 1, ball: 1 }),
    ]
    const harness = createHarness({ getBalls: async () => historyRows })
    harness.session.start()
    await waitFor(() => harness.connections.length === 1 && harness.session.getSnapshot().balls.length === 2)
    const update = (seq, cycle, innings, text) => ({
      type: 'commentary_update', matchId: 'demo', seq, cycle, innings, over: 1, ball: 1,
      commentary: { text, source: 'fallback', fallbackReason: 'quota_exhausted', generatedAt: '2026-12-24T12:00:00.000Z' },
    })
    harness.connections[0].frame(update(11, 2, 1, 'Cycle two delivery.'))
    harness.connections[0].frame(update(10, 1, 2, 'Prior innings delivery.'))

    expect(harness.session.getSnapshot().balls.map((ball) => [ball.seq, ball.cycle, ball.commentary])).toEqual([
      [10, 1, 'Prior innings delivery.'], [11, 2, 'Cycle two delivery.'],
    ])
    harness.session.stop()
  })

  it('refreshes authoritative snapshots at innings and cycle transitions while preserving the match-wide cursor', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    harness.setSnapshots(makeMatch(11, { cycle: 2, number: 1, runs: 0, wickets: 0, legalBalls: 0 }), makeScorecard(11, { cycle: 2, number: 1, runs: 0, wickets: 0, legalBalls: 0 }))
    const transition = event(11, { cycle: 2, innings: 1, batRuns: 0, extras: 0, totalRuns: 0, totalWickets: 0, legalBalls: 0 })
    await harness.connections[0].ball(transition)

    expect(harness.session.getSnapshot().match.currentCycle).toBe(2)
    expect(harness.session.getSnapshot().scorecard.cycle).toBe(2)
    expect(harness.session.getSnapshot().streamCursor).toBe(11)
    expect(harness.session.getSnapshot().balls).toContainEqual(transition)
    expect(harness.api.getMatch).toHaveBeenCalledTimes(2)
    harness.session.stop()
  })

  it('refreshes at a chase/innings terminal delivery before accepting the next cycle snapshot', async () => {
    const harness = createHarness({ match: makeMatch(10, { runs: 19 }), scorecard: makeScorecard(10, { runs: 19 }) })
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    harness.setSnapshots(makeMatch(11, { cycle: 2, number: 1, runs: 0, wickets: 0, legalBalls: 0 }), makeScorecard(11, { cycle: 2, number: 1, runs: 0, wickets: 0, legalBalls: 0 }))
    await harness.connections[0].ball(event(11, { batRuns: 1, totalRuns: 20, legalBalls: 11 }))

    expect(harness.session.getSnapshot().match.currentCycle).toBe(2)
    expect(harness.session.getSnapshot().scorecard.cycle).toBe(2)
    expect(harness.api.getScorecard).toHaveBeenCalledTimes(2)
    harness.session.stop()
  })

  it('accepts a newer authoritative snapshot without letting sync_complete skip a stream event', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    harness.setSnapshots(makeMatch(11, { runs: 11, legalBalls: 7 }), makeScorecard(11, { runs: 11, legalBalls: 7 }))
    harness.connections[0].frame({ type: 'sync_complete', matchId: 'demo', lastSeq: 10 })
    await waitFor(() => harness.session.getSnapshot().matchWatermark === 11)
    expect(harness.session.getSnapshot().streamCursor).toBe(10)

    await harness.connections[0].ball(event(11, { totalRuns: 11, legalBalls: 7 }))
    expect(harness.session.getSnapshot().streamCursor).toBe(11)
    expect(harness.session.getSnapshot().match.scoreboard.runs).toBe(11)
    harness.session.stop()
  })

  it('forwards persisted chat messages without moving the delivery cursor', async () => {
    const harness = createHarness()
    const received = []
    const unsubscribe = harness.session.subscribeChat((message) => received.push(message))
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    const message = {
      id: 71, matchId: 'demo', text: 'Great cover drive!', moderationStatus: 'approved', createdAt: new Date().toISOString(),
      user: { id: 7, name: 'Fan' },
    }
    harness.connections[0].frame({ type: 'chat_message', matchId: 'demo', message })

    expect(received).toEqual([message])
    expect(harness.session.getSnapshot().streamCursor).toBe(10)
    unsubscribe()
    harness.session.stop()
  })

  it('does not let an older REST response replace newer live view watermarks', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    await harness.connections[0].ball(event(11, { totalRuns: 11, legalBalls: 7 }))
    const before = harness.session.getSnapshot()
    harness.setSnapshots(makeMatch(10, { runs: 10 }), makeScorecard(10, { runs: 10 }))
    await harness.session.refreshSnapshots()
    const after = harness.session.getSnapshot()
    expect(after.match.scoreboard.runs).toBe(before.match.scoreboard.runs)
    expect(after.scorecard.innings[0].runs).toBe(before.scorecard.innings[0].runs)
    expect(after.matchWatermark).toBe(11)
    expect(after.scorecardWatermark).toBe(11)
    harness.session.stop()
  })

  it('accepts a new cycle at the same sequence and rejects a stale prior-cycle snapshot', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)

    const nextCycle = makeMatch(10, { cycle: 2, number: 1, runs: 0, wickets: 0, legalBalls: 0 })
    const nextCycleCard = makeScorecard(10, { cycle: 2, number: 1, runs: 0, wickets: 0, legalBalls: 0 })
    harness.setSnapshots(nextCycle, nextCycleCard)
    await harness.session.refreshSnapshots()
    expect(harness.session.getSnapshot().match.currentCycle).toBe(2)
    expect(harness.session.getSnapshot().scorecard.cycle).toBe(2)

    harness.setSnapshots(makeMatch(11, { cycle: 1, number: 2, runs: 19 }), makeScorecard(11, { cycle: 1, number: 2, runs: 19 }))
    await harness.session.refreshSnapshots()
    expect(harness.session.getSnapshot().match.currentCycle).toBe(2)
    expect(harness.session.getSnapshot().match.scoreboard.runs).toBe(0)
    expect(harness.session.getSnapshot().scorecard.cycle).toBe(2)

    harness.setSnapshots(makeMatch(9, { cycle: 3, number: 1, runs: 0, wickets: 0, legalBalls: 0 }), makeScorecard(9, { cycle: 3, number: 1, runs: 0, wickets: 0, legalBalls: 0 }))
    await harness.session.refreshSnapshots()
    expect(harness.session.getSnapshot().match.currentCycle).toBe(2)
    expect(harness.session.getSnapshot().match.lastSeq).toBe(10)
    harness.session.stop()
  })

  it('retries an initial snapshot pair that straddles a cycle transition', async () => {
    const harness = createHarness()
    harness.api.getMatch = vi.fn()
      .mockResolvedValueOnce(makeMatch(10, { cycle: 2, number: 1, runs: 0, wickets: 0, legalBalls: 0 }))
      .mockResolvedValueOnce(makeMatch(10, { cycle: 2, number: 1, runs: 0, wickets: 0, legalBalls: 0 }))
    harness.api.getScorecard = vi.fn()
      .mockResolvedValueOnce(makeScorecard(10, { cycle: 1, number: 2, runs: 15 }))
      .mockResolvedValueOnce(makeScorecard(10, { cycle: 2, number: 1, runs: 0, wickets: 0, legalBalls: 0 }))

    harness.session.start()
    await waitFor(() => harness.connections.length === 1)

    expect(harness.api.getMatch).toHaveBeenCalledTimes(2)
    expect(harness.api.getScorecard).toHaveBeenCalledTimes(2)
    expect(harness.session.getSnapshot().match.currentCycle).toBe(2)
    expect(harness.session.getSnapshot().scorecard.cycle).toBe(2)
    harness.session.stop()
  })

  it('loads a completed match result before opening a reconnect stream during the completion pause', async () => {
    const completedMatch = makeMatch(10, { cycle: 3, number: 2, runs: 101, wickets: 3, legalBalls: 80 })
    completedMatch.status = 'completed'
    completedMatch.scoreboard.status = 'completed'
    completedMatch.scoreboard.result = 'Australia won by 7 wickets'
    const completedCard = makeScorecard(10, { cycle: 3, number: 2, runs: 101, wickets: 3, legalBalls: 80 })
    completedCard.status = 'completed'
    completedCard.innings[0].status = 'completed'
    completedCard.innings[0].result = 'Australia won by 7 wickets'
    const harness = createHarness({ match: completedMatch, scorecard: completedCard })

    harness.session.start()
    await waitFor(() => harness.connections.length === 1)

    expect(harness.session.getSnapshot().match).toMatchObject({ status: 'completed', scoreboard: { result: 'Australia won by 7 wickets' } })
    expect(harness.session.getSnapshot().scorecard.status).toBe('completed')
    expect(harness.calls).toEqual([10])
    harness.session.stop()
  })

  it('exposes leaderboard frames and refreshes prediction consumers after WebSocket synchronization', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    const connection = harness.connections[0]
    connection.frame({ type: 'sync_complete', matchId: 'demo', lastSeq: 10 })
    expect(harness.session.getSnapshot().syncVersion).toBe(1)
    const update = {
      type: 'leaderboard_update', matchId: 'demo', lastSeq: 12,
      leaderboard: [{ rank: 1, user: { id: 7, name: 'Fan' }, points: 10, predictions: 1 }],
    }
    connection.frame(update)
    expect(harness.session.getSnapshot().leaderboardUpdate).toEqual(update)
    expect(harness.session.getSnapshot().streamCursor).toBe(10)
    harness.session.stop()
  })

  it('refreshes and exposes the completed result on the terminal live delivery', async () => {
    const harness = createHarness({ match: makeMatch(10, { runs: 19 }), scorecard: makeScorecard(10, { runs: 19 }) })
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    const completedMatch = makeMatch(11, { cycle: 1, number: 2, runs: 20, wickets: 3, legalBalls: 11 })
    completedMatch.status = 'completed'
    completedMatch.scoreboard.status = 'completed'
    completedMatch.scoreboard.result = 'Australia won by 7 wickets'
    const completedCard = makeScorecard(11, { cycle: 1, number: 2, runs: 20, wickets: 3, legalBalls: 11 })
    completedCard.status = 'completed'
    completedCard.innings[0].status = 'completed'
    completedCard.innings[0].result = 'Australia won by 7 wickets'
    harness.setSnapshots(completedMatch, completedCard)

    await harness.connections[0].ball(event(11, { batRuns: 1, totalRuns: 20, legalBalls: 11 }))

    expect(harness.session.getSnapshot().match).toMatchObject({ status: 'completed', scoreboard: { result: 'Australia won by 7 wickets' } })
    expect(harness.session.getSnapshot().scorecard).toMatchObject({ status: 'completed', innings: [{ result: 'Australia won by 7 wickets' }] })
    expect(harness.session.getSnapshot().streamCursor).toBe(11)
    harness.session.stop()
  })

  it('does not roll back newer live state when a manual retry receives stale snapshots', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    await harness.connections[0].ball(event(11, { totalRuns: 11, legalBalls: 7 }))
    const currentMatch = harness.session.getSnapshot().match
    const currentCard = harness.session.getSnapshot().scorecard
    harness.setSnapshots(makeMatch(10, { runs: 10 }), makeScorecard(10, { runs: 10 }))
    await harness.session.retry()

    expect(harness.session.getSnapshot().match).toEqual(currentMatch)
    expect(harness.session.getSnapshot().scorecard).toEqual(currentCard)
    expect(harness.calls.at(-1)).toBe(11)
    harness.session.stop()
  })

  it('keeps the feed empty if historical delivery retrieval fails and stops its connection on cleanup', async () => {
    const harness = createHarness({ getBalls: async () => { throw new Error('history unavailable') } })
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    await waitFor(() => Boolean(harness.session.getSnapshot().historyError))
    expect(harness.session.getSnapshot().balls).toEqual([])
    const connection = harness.connections[0]
    harness.session.stop()
    expect(connection.stopped).toBe(true)
    expect(harness.session.getSnapshot().status).toBe('disconnected')
  })

  it('allows recent history to be retried without restarting or fabricating the live stream', async () => {
    let calls = 0
    const recovered = event(10, { totalRuns: 10, legalBalls: 6 })
    const harness = createHarness({ getBalls: async () => {
      calls += 1
      if (calls === 1) throw new Error('temporary history failure')
      return [recovered]
    } })
    harness.session.start()
    await waitFor(() => harness.connections.length === 1 && Boolean(harness.session.getSnapshot().historyError))
    await harness.session.retryHistory()

    expect(harness.session.getSnapshot().historyError).toBeNull()
    expect(harness.session.getSnapshot().balls).toEqual([recovered])
    expect(harness.connections[0].stopped).toBe(false)
    harness.session.stop()
  })

  it('ignores stale callbacks after the match session is stopped', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    const connection = harness.connections[0]
    harness.session.stop()
    await connection.ball(event(11, { totalRuns: 11, legalBalls: 7 }))
    expect(harness.session.getSnapshot().streamCursor).toBe(10)
    expect(harness.session.getSnapshot().balls).toEqual([])
  })

  it('supports StrictMode-style start, cleanup, and start without keeping the old socket active', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    const first = harness.connections[0]
    harness.session.stop()
    harness.session.start()
    await waitFor(() => harness.connections.length === 2)
    const second = harness.connections[1]

    expect(first.stopped).toBe(true)
    expect(second.started).toBe(true)
    await first.ball(event(11, { totalRuns: 11, legalBalls: 7 }))
    expect(harness.session.getSnapshot().balls).toEqual([])
    harness.session.stop()
  })

  it('rejects malformed delivery payloads without advancing any cursor or view watermark', async () => {
    const harness = createHarness()
    harness.session.start()
    await waitFor(() => harness.connections.length === 1)
    await expect(harness.connections[0].ball({ ...event(11, { totalRuns: 11, legalBalls: 7 }), runs: 99 })).rejects.toThrow('malformed delivery')
    expect(harness.session.getSnapshot().streamCursor).toBe(10)
    expect(harness.session.getSnapshot().matchWatermark).toBe(10)
    harness.session.stop()
  })
})
