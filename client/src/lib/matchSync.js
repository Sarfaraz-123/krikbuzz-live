import { createMatchConnection } from './matchConnection.js'
import { validChatMessage, validCommentaryUpdate, validInningsSummary, validSyncError, validLeaderboardUpdate } from './matchProtocol.js'
import { formatOvers } from './cricket.js'
import { loadCachedScorecard, saveCachedScorecard } from './scorecardCache.js'

const RECENT_BALL_COUNT = 50

function validSeq(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function snapshotIsAtLeast(candidateCycle, candidateSeq, currentCycle, currentSeq) {
  return currentCycle == null || (candidateCycle >= currentCycle && candidateSeq >= currentSeq)
}

async function fetchCycleAlignedSnapshots(api, matchId, signal) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const [match, scorecard] = await Promise.all([
      api.getMatch(matchId, { signal }),
      api.getScorecard(matchId, { signal }),
    ])
    if (match.id !== matchId || scorecard.matchId !== matchId) throw new Error('The backend returned a different match.')
    if (match.currentCycle === scorecard.cycle) return { match, scorecard }
  }
  throw new Error('The match cycle changed while loading snapshots. Retry synchronization.')
}

function validDelivery(event, matchId) {
  const person = (value) => value && (typeof value.id === 'string' || Number.isSafeInteger(value.id)) && typeof value.name === 'string'
  return Boolean(event?.type === 'ball' && event.matchId === matchId && validSeq(event.seq) && event.seq > 0 &&
    Number.isSafeInteger(event.cycle) && Number.isSafeInteger(event.innings) && Number.isSafeInteger(event.over) && Number.isSafeInteger(event.ball) &&
    person(event.batsman) && person(event.nonStriker) && person(event.bowler) && Number.isSafeInteger(event.batRuns) &&
    Number.isSafeInteger(event.extras) && Number.isSafeInteger(event.runs) && event.runs === event.batRuns + event.extras &&
    (event.extraType === null || typeof event.extraType === 'string') && typeof event.isLegal === 'boolean' && typeof event.isWicket === 'boolean' &&
    Number.isSafeInteger(event.totalRuns) && Number.isSafeInteger(event.totalWickets) && Number.isSafeInteger(event.legalBalls) && typeof event.committedAt === 'string')
}

function sameInnings(innings, event) {
  return innings?.cycle === event.cycle && innings?.number === event.innings
}

function overRate(runs, legalBalls) {
  return legalBalls > 0 ? Number(((runs * 6) / legalBalls).toFixed(2)) : 0
}

function replaceInnings(innings, event) {
  return {
    ...innings,
    runs: event.totalRuns,
    wickets: event.totalWickets,
    legalBalls: event.legalBalls,
    overs: formatOvers(event.legalBalls),
    runRate: overRate(event.totalRuns, event.legalBalls),
  }
}

function patchMatch(match, event) {
  const innings = match.innings.map((item) => sameInnings(item, event) ? replaceInnings(item, event) : item)
  const scoreboard = sameInnings(match.scoreboard, event) ? replaceInnings(match.scoreboard, event) : match.scoreboard
  return { ...match, innings, scoreboard, lastSeq: event.seq }
}

function patchScorecard(scorecard, event) {
  const innings = scorecard.innings.map((item) => {
    if (item.number !== event.innings || scorecard.cycle !== event.cycle) return item

    const batting = item.batting.map((row) => {
      if (row.player.id !== event.batsman.id) return row
      const runs = row.runs + event.batRuns
      const ballsFaced = row.ballsFaced + (event.extraType === 'wide' ? 0 : 1)
      return {
        ...row,
        runs,
        ballsFaced,
        fours: row.fours + (event.batRuns === 4 ? 1 : 0),
        sixes: row.sixes + (event.batRuns === 6 ? 1 : 0),
        dismissals: row.dismissals + (event.isWicket ? 1 : 0),
        strikeRate: ballsFaced > 0 ? Number(((runs * 100) / ballsFaced).toFixed(2)) : 0,
      }
    })
    const bowling = item.bowling.map((row) => {
      if (row.player.id !== event.bowler.id) return row
      const legalBalls = row.legalBalls + (event.isLegal ? 1 : 0)
      const runsConceded = row.runsConceded + event.runs
      return {
        ...row,
        legalBalls,
        overs: formatOvers(legalBalls),
        runsConceded,
        wickets: row.wickets + (event.isWicket ? 1 : 0),
        economy: overRate(runsConceded, legalBalls),
      }
    })
    return { ...replaceInnings(item, event), batting, bowling }
  })
  return { ...scorecard, innings, lastSeq: event.seq }
}

function mergeBalls(current, incoming, limit = RECENT_BALL_COUNT) {
  const bySeq = new Map(current.map((event) => [`${event.matchId}:${event.seq}`, event]))
  for (const event of incoming) {
    const key = `${event.matchId}:${event.seq}`
    const previous = bySeq.get(key)
    const merged = { ...previous, ...event }
    for (const field of ['commentary', 'commentarySource', 'commentaryFallbackReason', 'commentaryGeneratedAt']) {
      if ((event[field] === undefined || event[field] === null) && previous?.[field] != null) merged[field] = previous[field]
    }
    if (merged.commentarySource) merged.commentaryPending = false
    bySeq.set(key, merged)
  }
  return [...bySeq.values()]
    .sort((left, right) => left.seq - right.seq)
    .slice(-limit)
}

function mergeInningsSummaries(current, incoming) {
  const byKey = new Map()
  for (const item of [...current, ...incoming]) {
    if (!item || typeof item.matchId !== 'string' || !Number.isSafeInteger(item.cycle) || !Number.isSafeInteger(item.innings)) continue
    byKey.set(`${item.matchId}:${item.cycle}:${item.innings}`, item)
  }
  return [...byKey.values()].sort((left, right) => right.cycle - left.cycle || right.innings - left.innings).slice(0, 40)
}

function applyCommentary(ball, frame) {
  if (!ball || ball.matchId !== frame.matchId || ball.seq !== frame.seq || ball.cycle !== frame.cycle ||
    ball.innings !== frame.innings || ball.over !== frame.over || ball.ball !== frame.ball) return ball
  return {
    ...ball,
    commentary: frame.commentary.text,
    commentarySource: frame.commentary.source,
    commentaryFallbackReason: frame.commentary.fallbackReason,
    commentaryGeneratedAt: frame.commentary.generatedAt,
    commentaryPending: false,
  }
}

function findsScorecardPlayers(scorecard, event) {
  const innings = scorecard.innings.find((item) => item.number === event.innings && scorecard.cycle === event.cycle)
  return innings && innings.batting.some((row) => row.player.id === event.batsman.id) && innings.bowling.some((row) => row.player.id === event.bowler.id)
}

export class MatchSyncSession {
  constructor({
    matchId,
    api,
    webSocketUrl,
    WebSocketImpl = globalThis.WebSocket,
    connectionFactory = createMatchConnection,
  }) {
    if (!matchId || !api) throw new TypeError('matchId and api are required')
    this.matchId = matchId
    this.api = api
    this.webSocketUrl = webSocketUrl
    this.WebSocketImpl = WebSocketImpl
    this.connectionFactory = connectionFactory
    this.connection = null
    this.abortController = null
    this.refreshPromise = null
    this.running = false
    this.epoch = 0
    this.streamCursor = 0
    this.matchWatermark = null
    this.scorecardWatermark = null
    this.listeners = new Set()
    this.chatListeners = new Set()
    this.pendingCommentaries = new Map()
    this.state = {
      status: 'loading',
      match: null,
      scorecard: null,
      balls: [],
      inningsSummaries: [],
      streamCursor: 0,
      matchWatermark: null,
      scorecardWatermark: null,
      error: null,
      historyError: null,
      historyLoading: false,
      syncVersion: 0,
      leaderboardUpdate: null,
      cacheUpdatedAt: null,
    }
  }

  getSnapshot = () => this.state

  subscribe = (listener) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  subscribeChat = (listener) => {
    this.chatListeners.add(listener)
    return () => this.chatListeners.delete(listener)
  }

  publish(next) {
    this.state = { ...this.state, ...next }
    for (const listener of this.listeners) listener()
  }

  start() {
    if (this.running) return
    this.running = true
    const epoch = ++this.epoch
    this.abortController = new AbortController()
    if (!this.state.match || !this.state.scorecard) {
      const cached = loadCachedScorecard(this.matchId)
      if (cached) {
        this.matchWatermark = cached.match.lastSeq
        this.scorecardWatermark = cached.scorecard.lastSeq
        this.streamCursor = Math.min(this.matchWatermark, this.scorecardWatermark)
        this.publish({
          match: cached.match,
          scorecard: cached.scorecard,
          matchWatermark: this.matchWatermark,
          scorecardWatermark: this.scorecardWatermark,
          streamCursor: this.streamCursor,
          cacheUpdatedAt: cached.updatedAt,
          inningsSummaries: mergeInningsSummaries(this.state.inningsSummaries, cached.match.inningsSummaries ?? []),
        })
      }
    }
    if (globalThis.navigator?.onLine === false) {
      this.publish({
        status: this.state.match && this.state.scorecard ? 'disconnected' : 'error',
        error: this.state.match && this.state.scorecard ? null : new Error('You are offline and no saved scorecard is available on this device.'),
      })
      return
    }
    this.publish({ status: 'loading', error: null, historyError: null, historyLoading: false })
    void this.loadInitial(epoch)
  }

  async loadInitial(epoch) {
    try {
      const signal = this.abortController.signal
      const replayFrom = this.state.match && this.state.scorecard ? this.streamCursor : null
      const { match, scorecard } = await fetchCycleAlignedSnapshots(this.api, this.matchId, signal)
      if (!this.isCurrent(epoch)) return
      if (!validSeq(match.lastSeq) || !validSeq(scorecard.lastSeq)) throw new Error('A match snapshot has an invalid sequence watermark.')

      let nextMatch = this.state.match
      let nextScorecard = this.state.scorecard
      if (snapshotIsAtLeast(match.currentCycle, match.lastSeq, this.state.match?.currentCycle, this.matchWatermark)) {
        nextMatch = match
        this.matchWatermark = match.lastSeq
      }
      if (snapshotIsAtLeast(scorecard.cycle, scorecard.lastSeq, this.state.scorecard?.cycle, this.scorecardWatermark)) {
        nextScorecard = scorecard
        this.scorecardWatermark = scorecard.lastSeq
      }
      const requestedCursor = replayFrom ?? Math.min(this.matchWatermark, this.scorecardWatermark)
      this.streamCursor = Math.max(this.streamCursor, requestedCursor)
      this.publish({
        status: 'connecting',
        match: nextMatch,
        scorecard: nextScorecard,
        inningsSummaries: mergeInningsSummaries(this.state.inningsSummaries, nextMatch?.inningsSummaries ?? []),
        matchWatermark: this.matchWatermark,
        scorecardWatermark: this.scorecardWatermark,
        streamCursor: this.streamCursor,
        error: null,
      })
      this.cacheSnapshots(nextMatch, nextScorecard)
      if (globalThis.navigator?.onLine === false) {
        this.publish({ status: 'disconnected' })
        return
      }

      const historySince = Math.max(0, requestedCursor - RECENT_BALL_COUNT)
      this.historySince = historySince
      void this.loadHistory(historySince, epoch)
      this.openConnection(requestedCursor, epoch)
    } catch (error) {
      if (!this.isCurrent(epoch) || error?.name === 'AbortError') return
      this.publish({ status: 'error', error })
    }
  }

  isCurrent(epoch) {
    return this.running && this.epoch === epoch
  }

  async loadHistory(since, epoch) {
    this.publish({ historyLoading: true, historyError: null })
    try {
      const balls = await this.api.getBalls(this.matchId, since, { signal: this.abortController.signal })
      if (this.isCurrent(epoch)) {
        const merged = mergeBalls(this.state.balls, balls)
        const decorated = merged.map((ball) => {
          const frame = this.pendingCommentaries.get(ball.seq)
          if (!frame) return ball
          this.pendingCommentaries.delete(ball.seq)
          return applyCommentary(ball, frame)
        })
        this.publish({ balls: decorated, historyError: null })
      }
    } catch (error) {
      if (this.isCurrent(epoch) && error?.name !== 'AbortError') this.publish({ historyError: error })
    } finally {
      if (this.isCurrent(epoch)) this.publish({ historyLoading: false })
    }
  }

  retryHistory() {
    if (!this.running || !validSeq(this.historySince)) return Promise.resolve()
    return this.loadHistory(this.historySince, this.epoch)
  }

  openConnection(since, epoch) {
    this.connection = this.connectionFactory({
      matchId: this.matchId,
      since,
      commentarySince: () => this.commentaryReplayFloor(),
      urlFactory: (matchId, cursor, commentarySince) => this.webSocketUrl(matchId, cursor, commentarySince),
      WebSocketImpl: this.WebSocketImpl,
      onBall: (event, deliveryInfo) => this.applyDelivery(event, epoch, deliveryInfo),
      onMessage: (frame) => this.onFrame(frame, epoch),
      onError: (error) => this.onConnectionError(error, epoch),
      onStateChange: ({ state }) => {
        if (this.isCurrent(epoch)) this.publish({ status: state })
      },
    })
    this.connection.start()
  }

  onFrame(frame, epoch) {
    if (!this.isCurrent(epoch)) return
    if (validChatMessage(frame, this.matchId)) {
      for (const listener of this.chatListeners) {
        try { listener(frame.message) } catch { /* A chat view error must not affect delivery synchronization. */ }
      }
    }
    if (validLeaderboardUpdate(frame, this.matchId)) {
      this.publish({ leaderboardUpdate: frame })
    }
    if (validInningsSummary(frame, this.matchId)) {
      const inningsSummaries = mergeInningsSummaries(this.state.inningsSummaries, [frame])
      const match = this.state.match ? { ...this.state.match, inningsSummaries } : this.state.match
      this.publish({ inningsSummaries, match })
    }
    if (frame.type === 'commentary_update') this.applyCommentaryUpdate(frame)
    if (validSyncError(frame, this.matchId, 'commentary_sync_error') && validSeq(this.historySince)) {
      void this.loadHistory(this.historySince, epoch)
    }
    if (validSyncError(frame, this.matchId, 'innings_summary_sync_error')) {
      void this.refreshSnapshots().catch((error) => {
        if (this.isCurrent(epoch) && error?.name !== 'AbortError') this.publish({ error })
      })
    }
    if (frame.type === 'error') {
      const error = new Error(frame.message || 'The live connection reported an error.')
      error.code = frame.code
      this.publish({ error })
    }
    if (frame.type === 'sync_complete') {
      this.publish({ syncVersion: this.state.syncVersion + 1 })
      void this.refreshSnapshots().catch((error) => {
        if (this.isCurrent(epoch) && error?.name !== 'AbortError') this.publish({ error })
      })
    }
  }

  commentaryReplayFloor() {
    const earliestVisible = this.state.balls[0]?.seq
    return Number.isSafeInteger(earliestVisible)
      ? Math.max(0, earliestVisible - 1)
      : Math.max(0, this.streamCursor - RECENT_BALL_COUNT)
  }

  applyCommentaryUpdate(frame) {
    if (!validCommentaryUpdate(frame, this.matchId)) return false
    const existing = this.state.balls.find((ball) => ball.seq === frame.seq)
    if (existing) {
      if (existing.cycle !== frame.cycle || existing.innings !== frame.innings || existing.over !== frame.over || existing.ball !== frame.ball) return false
      if (existing.commentary === frame.commentary.text && existing.commentarySource === frame.commentary.source) return true
      this.publish({ balls: mergeBalls(this.state.balls, [applyCommentary(existing, frame)]) })
      return true
    }

    const earliestVisible = this.state.balls[0]?.seq
    if (Number.isSafeInteger(earliestVisible) && frame.seq < earliestVisible) return false
    this.pendingCommentaries.set(frame.seq, frame)
    while (this.pendingCommentaries.size > RECENT_BALL_COUNT * 2) {
      const oldest = Math.min(...this.pendingCommentaries.keys())
      this.pendingCommentaries.delete(oldest)
    }
    return true
  }

  onConnectionError(error, epoch) {
    if (this.isCurrent(epoch)) this.publish({ error })
  }

  async refreshSnapshots() {
    if (!this.running) return
    if (this.refreshPromise) return this.refreshPromise
    const epoch = this.epoch
    const signal = this.abortController.signal
    const operation = fetchCycleAlignedSnapshots(this.api, this.matchId, signal).then(({ match, scorecard }) => {
      if (!this.isCurrent(epoch)) return
      let nextMatch = this.state.match
      let nextScorecard = this.state.scorecard
      if (snapshotIsAtLeast(match.currentCycle, match.lastSeq, this.state.match?.currentCycle, this.matchWatermark)) {
        nextMatch = match
        this.matchWatermark = match.lastSeq
      }
      if (snapshotIsAtLeast(scorecard.cycle, scorecard.lastSeq, this.state.scorecard?.cycle, this.scorecardWatermark)) {
        nextScorecard = scorecard
        this.scorecardWatermark = scorecard.lastSeq
      }
      this.publish({
        match: nextMatch,
        scorecard: nextScorecard,
        inningsSummaries: mergeInningsSummaries(this.state.inningsSummaries, nextMatch?.inningsSummaries ?? []),
        matchWatermark: this.matchWatermark,
        scorecardWatermark: this.scorecardWatermark,
        error: null,
      })
      this.cacheSnapshots(nextMatch, nextScorecard)
    }).finally(() => {
      if (this.refreshPromise === operation) this.refreshPromise = null
    })
    this.refreshPromise = operation
    return operation
  }

  async ensureSnapshotsFor(event) {
    const matchHasInnings = this.state.match?.innings.some((innings) => sameInnings(innings, event))
    const cardHasPlayers = findsScorecardPlayers(this.state.scorecard, event)
    const scorecardInnings = this.state.scorecard?.innings.find((item) => item.number === event.innings && this.state.scorecard.cycle === event.cycle)
    const inningsEnded = scorecardInnings && (
      event.totalWickets >= 10 ||
      event.legalBalls >= 120 ||
      (scorecardInnings.target != null && event.totalRuns >= scorecardInnings.target)
    )

    if ((event.seq > this.matchWatermark && !matchHasInnings) || (event.seq > this.scorecardWatermark && !cardHasPlayers) || inningsEnded) {
      await this.refreshSnapshots()
      const snapshotsBehindEvent = event.seq > this.matchWatermark || event.seq > this.scorecardWatermark
      const stillMissing = (event.seq > this.matchWatermark && !this.state.match?.innings.some((innings) => sameInnings(innings, event))) ||
        (event.seq > this.scorecardWatermark && !findsScorecardPlayers(this.state.scorecard, event))
      if (snapshotsBehindEvent && (stillMissing || inningsEnded)) {
        // An overlapping refresh may have started before this post-commit event. Retry once after it settles.
        await this.refreshSnapshots()
      }
      if (inningsEnded && (event.seq > this.matchWatermark || event.seq > this.scorecardWatermark)) {
        throw new Error(`Authoritative snapshots have not reached completed delivery ${event.seq}; reconnect to recover safely.`)
      }
    }

    if (event.seq > this.matchWatermark && !this.state.match?.innings.some((innings) => sameInnings(innings, event))) {
      throw new Error(`Match snapshot does not contain delivery ${event.seq}; reconnect to recover safely.`)
    }
    if (event.seq > this.scorecardWatermark && !findsScorecardPlayers(this.state.scorecard, event)) {
      throw new Error(`Scorecard snapshot does not contain delivery ${event.seq}; reconnect to recover safely.`)
    }
  }

  async applyDelivery(event, epoch, deliveryInfo) {
    if (!this.isCurrent(epoch)) return
    if (!validDelivery(event, this.matchId)) throw new Error('Received a malformed delivery event.')
    if (event.seq > this.streamCursor && event.seq !== this.streamCursor + 1) throw new Error(`Delivery gap: expected ${this.streamCursor + 1}, received ${event.seq}.`)
    await this.ensureSnapshotsFor(event)
    if (!this.isCurrent(epoch)) return

    let match = this.state.match
    let scorecard = this.state.scorecard
    if (event.seq > this.matchWatermark) {
      match = patchMatch(match, event)
      this.matchWatermark = event.seq
    }
    if (event.seq > this.scorecardWatermark && findsScorecardPlayers(scorecard, event)) {
      scorecard = patchScorecard(scorecard, event)
      this.scorecardWatermark = event.seq
    }

    this.streamCursor = Math.max(this.streamCursor, event.seq)
    const pendingCommentary = this.pendingCommentaries.get(event.seq)
    const previousBall = this.state.balls.find((ball) => ball.matchId === event.matchId && ball.seq === event.seq)
    const commentaryAlreadyAvailable = Boolean(event.commentarySource || previousBall?.commentarySource)
    const appliedEvent = pendingCommentary
      ? applyCommentary(event, pendingCommentary)
      : deliveryInfo?.isReplay === false && !commentaryAlreadyAvailable
        ? { ...event, commentaryPending: true }
        : event
    if (pendingCommentary) this.pendingCommentaries.delete(event.seq)
    this.publish({
      match,
      scorecard,
      matchWatermark: this.matchWatermark,
      scorecardWatermark: this.scorecardWatermark,
      streamCursor: this.streamCursor,
      balls: mergeBalls(this.state.balls, [appliedEvent]),
      historyError: null,
    })
    this.cacheSnapshots(match, scorecard)
  }

  cacheSnapshots(match, scorecard) {
    if (!match || !scorecard) return
    const updatedAt = new Date().toISOString()
    if (saveCachedScorecard(match, scorecard, updatedAt)) this.publish({ cacheUpdatedAt: updatedAt })
  }

  async retry() {
    if (!this.running) this.running = true
    this.epoch += 1
    const epoch = this.epoch
    this.abortController?.abort()
    this.connection?.stop()
    this.connection = null
    this.abortController = new AbortController()
    this.refreshPromise = null
    this.publish({ status: 'loading', error: null, historyError: null, historyLoading: false })
    await this.loadInitial(epoch)
  }

  pause() {
    if (!this.running) return
    this.connection?.stop()
    this.connection = null
    this.publish({ status: 'disconnected' })
  }

  stop() {
    this.epoch += 1
    this.running = false
    this.abortController?.abort()
    this.connection?.stop()
    this.connection = null
    this.refreshPromise = null
    this.pendingCommentaries.clear()
    this.publish({ status: 'disconnected', historyLoading: false })
  }
}

export function createMatchSyncSession(options) {
  return new MatchSyncSession(options)
}

export { mergeBalls, patchScorecard }
