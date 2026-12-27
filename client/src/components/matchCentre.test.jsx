import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { CurrentOver, DeliveryFeed } from './DeliveryFeed.jsx'
import { DeliveryIndicator } from './DeliveryIndicator.jsx'
import { MatchCard } from './MatchCard.jsx'
import { BattingTable, BowlingTable, Scorecard } from './ScorecardTables.jsx'
import { Scoreboard } from './Scoreboard.jsx'
import { MessagePanel } from './StatusIndicator.jsx'
import { PredictionPanel } from './PredictionPanel.jsx'
import { ChatPanel } from './ChatPanel.jsx'
import { ballHistoryFixture, matchDetailFixtures, matchListFixture, scorecardFixtures } from '../data/fixtures.js'
import { MatchDetailView } from '../pages/MatchDetailPage.jsx'
import { MatchesPage } from '../pages/MatchesPage.jsx'
import { AppRoutes } from '../App.jsx'

const demoMatch = matchDetailFixtures.get('demo')
const demoScorecard = scorecardFixtures.get('demo')
const demoBalls = ballHistoryFixture.balls

function render(element) {
  return renderToStaticMarkup(element)
}

describe('match-centre presentation', () => {
  it('renders next-over prediction choices, account entry, history, and leaderboard states', () => {
    const match = { ...demoMatch, status: 'live', currentCycle: 1, scoreboard: { ...demoMatch.scoreboard, number: 1, status: 'live', legalBalls: 0 } }
    const html = render(<PredictionPanel match={match} scorecard={demoScorecard} />)
    expect(html).toContain('Next-over prediction')
    expect(html).toContain('1st innings · Over 1')
    expect(html).toContain('0-5')
    expect(html).toContain('6-10')
    expect(html).toContain('11+')
    expect(html).toContain('Sign in or create a fan account')
    expect(html).toContain('Leaderboard')
  })

  it('moves prediction eligibility past an over that has started on an illegal ball', () => {
    const match = { ...demoMatch, status: 'live', currentCycle: 1, scoreboard: { ...demoMatch.scoreboard, number: 1, status: 'live', legalBalls: 0 } }
    const wide = { cycle: 1, innings: 1, over: 1, extraType: 'wide' }
    const html = render(<PredictionPanel match={match} scorecard={demoScorecard} balls={[wide]} />)
    expect(html).toContain('1st innings · Over 2')
    expect(html).toContain('Over 1 has started')
  })

  it('renders the upcoming target and availability state for a fan prediction', () => {
    const match = { ...demoMatch, status: 'live', currentCycle: 1, scoreboard: { ...demoMatch.scoreboard, number: 1, status: 'live', legalBalls: 0 } }
    const html = render(<PredictionPanel match={match} scorecard={demoScorecard} />)
    expect(html).toContain('Next: 1st innings · Over 1')
    expect(html).toContain('Choose before the first delivery of this over.')
  })

  it('renders public match chat, connection state, and fan authentication entry', () => {
    const html = render(<ChatPanel matchId="demo" status="connected" />)
    expect(html).toContain('Fan chat')
    expect(html).toContain('Live')
    expect(html).toContain('Sign in to join the chat')
    expect(html).toContain('Loading chat')
  })

  it('shows the admin moderation queue for a signed-in admin instead of fan compose controls', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: () => JSON.stringify({ token: 'test-token', user: { id: 8, name: 'Admin', role: 'admin' } }) },
    })
    try {
      const html = render(<ChatPanel matchId="demo" status="connected" />)
      expect(html).toContain('Pending messages')
      expect(html).toContain('Loading pending messages…')
      expect(html).not.toContain('Your message')
      expect(html).not.toContain('Sign in to join the chat')
    } finally {
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
      else delete globalThis.localStorage
    }
  })

  it('renders a persisted match card with live status and a match-specific link', () => {
    const html = render(<MemoryRouter><MatchCard match={demoMatch} /></MemoryRouter>)
    expect(html).toContain('Cycle 1')
    expect(html).toContain('Australia need 27 runs from 21 balls')
    expect(html).toContain('href="/matches/demo"')
    expect(html).toContain('India')
    expect(html).toContain('Australia')
    expect(html).not.toContain('Preview fixture')
  })

  it('shows the persisted result for a completed card without labelling the previous innings as a target', () => {
    const match = { ...demoMatch, status: 'completed', scoreboard: { ...demoMatch.scoreboard, result: 'Australia won by 7 wickets' } }
    const html = render(<MemoryRouter><MatchCard match={match} /></MemoryRouter>)
    expect(html).toContain('Australia won by 7 wickets')
    expect(html).toContain('See final scorecard')
    expect(html).not.toContain('Target 169')
  })

  it('renders current innings score, both innings, target, and required rate', () => {
    const html = render(<Scoreboard match={demoMatch} scorecard={demoScorecard} connectionStatus="connected" />)
    expect(html).toContain('142/5')
    expect(html).toContain('16.3')
    expect(html).toContain('Australia need 27 runs from 21 balls')
    expect(html).toContain('Required run rate')
    expect(html).toContain('7.71')
    expect(html).toContain('IND')
    expect(html).toContain('AUS')
    expect(html).toContain('Cycle 1')
    expect(html).toContain('Match live')
    expect(html).toContain('Stream connected')
    expect(html).toContain('aria-label="Runs toward target"')
    expect(html).toContain('Target progress')
    expect(html).toContain('aria-valuemax="169"')
    expect(html).toContain('aria-valuenow="142"')
  })

  it('shows a pending marker only until commentary is attached to a delivery', () => {
    const base = demoBalls[0]
    const pending = { ...base, commentary: null, commentarySource: null, commentaryPending: true }
    const settled = { ...pending, commentary: 'Steve Smith scores a single off Jasprit Bumrah.', commentarySource: 'ai', commentaryPending: false }
    const pendingHtml = render(<DeliveryFeed balls={[pending]} match={demoMatch} />)
    const settledHtml = render(<DeliveryFeed balls={[settled]} match={demoMatch} />)

    expect(pendingHtml).toContain('Commentary pending…')
    expect(pendingHtml).toContain('Newest first')
    expect(pendingHtml).toContain('Ball-by-ball')
    expect(settledHtml).toContain('AI commentary')
    expect(settledHtml).not.toContain('Commentary pending…')
  })

  it('renders accessible batting and bowling tables without inventing dismissals', () => {
    const html = render(<Scorecard scorecard={demoScorecard} />)
    expect(html).toContain('<table')
    expect(html).toContain('aria-label="Australia batting scorecard"')
    expect(html).toContain('>SR<')
    expect(html).toContain('ECO')
    expect(html).toContain('aria-label="Choose scorecard innings"')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('aria-pressed="false"')
    expect(html).toContain('>Total</th>')
    expect(html).toContain('142/5')
    expect(html).not.toContain('Dismissals</th>')
    expect(html).not.toContain('1 out')
    expect(html).not.toContain('No balls faced')
    expect(html).not.toContain('did-not-bat')

    const firstInnings = demoScorecard.innings[0]
    const batting = render(<BattingTable innings={firstInnings} />)
    const bowling = render(<BowlingTable innings={firstInnings} />)
    const expectedExtras = firstInnings.runs - firstInnings.batting.reduce((total, row) => total + row.runs, 0)
    expect(batting).toContain('>Out</small>')
    expect(batting).toContain('>Not out</small>')
    expect(batting).toContain(`>Extras</th><td colSpan="5" class="batting-total-value">${expectedExtras}</td>`)
    expect(batting).toContain('>Total</th>')
    expect(bowling).toContain('>O</th>')
    expect(bowling).toContain('>ECO</th>')
    expect(bowling).not.toContain('>Economy</th>')
    expect(bowling).not.toContain('>M</th>')
    expect(bowling).not.toContain('No deliveries')
    expect(batting.match(/class="numeric-heading"/g)).toHaveLength(5)
    expect(bowling.match(/class="numeric-heading"/g)).toHaveLength(4)
  })

  it('keeps the first-innings run-rate metric compact and the yet-to-bat label visible', () => {
    const firstInningsMatch = {
      ...demoMatch,
      scoreboard: { ...demoMatch.scoreboard, number: 1, battingTeam: demoMatch.teamA, bowlingTeam: demoMatch.teamB, target: null },
    }
    const html = render(<Scoreboard match={firstInningsMatch} scorecard={{ ...demoScorecard, innings: [demoScorecard.innings[0]] }} connectionStatus="connected" />)
    expect(html).toContain('score-metrics-single')
    expect(html).toContain('CRR · Current run rate')
    expect(html).toContain('Yet to bat')
    expect(html).not.toContain('Required run rate')
  })

  it('renders the current over with illegal deliveries and feed outcomes', () => {
    const html = render(<><CurrentOver balls={demoBalls} /><DeliveryFeed balls={demoBalls} /></>)
    expect(html).toContain('Current over')
    expect(html).toContain('aria-label="Wide, 1 total run"')
    expect(html).toContain('aria-label="No ball, 1 total run"')
    expect(html).toContain('Wicket')
    expect(html).toContain('Steve Smith')
    expect(html).toContain('data-seq="141"')
  })

  it('renders persisted AI and deterministic fallback commentary with source labels', () => {
    const deliveries = [
      { ...demoBalls[0], commentary: 'A single.', commentarySource: 'ai', commentaryFallbackReason: null },
      { ...demoBalls[1], commentary: 'A dot ball.', commentarySource: 'fallback', commentaryFallbackReason: 'quota_exhausted' },
    ]
    const html = render(<DeliveryFeed balls={deliveries} />)
    expect(html).toContain('A single.')
    expect(html).toContain('AI commentary')
    expect(html).toContain('A dot ball.')
    expect(html).toContain('Data-based fallback')
  })

  it('uses consistent semantic delivery indicators and preserves combined extra, run, and wicket information', () => {
    const wideWicket = { ...demoBalls[0], extraType: 'wide', extras: 2, runs: 2, isWicket: true }
    const noBallBoundary = { ...demoBalls[0], extraType: 'no_ball', batRuns: 4, extras: 1, runs: 5, isWicket: false }
    const html = render(<>
      <DeliveryIndicator event={{ ...demoBalls[0], extraType: null, batRuns: 0, runs: 0, isWicket: false }} />
      <DeliveryIndicator event={{ ...demoBalls[0], extraType: null, batRuns: 4, runs: 4, isWicket: false }} />
      <DeliveryIndicator event={{ ...demoBalls[0], extraType: null, batRuns: 6, runs: 6, isWicket: false }} />
      <DeliveryIndicator event={{ ...demoBalls[0], extraType: null, isWicket: true }} />
      <DeliveryIndicator event={wideWicket} />
      <DeliveryIndicator event={noBallBoundary} />
    </>)
    expect(html).toContain('delivery-indicator-neutral')
    expect(html).toContain('delivery-indicator-four')
    expect(html).toContain('delivery-indicator-six')
    expect(html).toContain('delivery-indicator-wicket')
    expect(html).toContain('aria-label="Wide, 2 total runs, wicket"')
    expect(html).toContain('>Wd</span><small class="delivery-indicator-runs">+2</small><small class="delivery-indicator-wicket-badge">W</small>')
    expect(html).toContain('aria-label="No ball, 5 total runs"')
    expect(html).toContain('>Nb</span><small class="delivery-indicator-runs">+5</small>')
  })

  it('displays cricket delivery notation while keeping the current-over heading ordinal', () => {
    const deliveries = [
      { ...demoBalls[0], seq: 1, cycle: 1, innings: 1, over: 1, ball: 1 },
      { ...demoBalls[0], seq: 6, cycle: 1, innings: 1, over: 1, ball: 6 },
      { ...demoBalls[0], seq: 7, cycle: 1, innings: 1, over: 2, ball: 1 },
      { ...demoBalls[0], seq: 120, cycle: 1, innings: 2, over: 20, ball: 6 },
    ]
    const html = render(<><CurrentOver balls={deliveries} /><DeliveryFeed balls={deliveries} /></>)
    expect(html).toContain('Current over 20')
    expect(html).toContain('delivery-over">0.1')
    expect(html).toContain('delivery-over">0.6')
    expect(html).toContain('delivery-over">1.1')
    expect(html).toContain('delivery-over">19.6')
  })

  it('starts a new innings and cycle at 0.1 while applying the same formatter to history and stream events', () => {
    const history = { ...demoBalls[0], seq: 10, cycle: 1, innings: 2, over: 20, ball: 6, runs: 4, batRuns: 4, extraType: null, isWicket: false }
    const replay = { ...demoBalls[0], seq: 11, cycle: 2, innings: 1, over: 1, ball: 1, runs: 6, batRuns: 6, extraType: null, isWicket: false }
    const live = { ...demoBalls[0], seq: 12, cycle: 2, innings: 2, over: 1, ball: 1, runs: 2, batRuns: 2, extraType: null, isWicket: false }
    const html = render(<><CurrentOver balls={[history, replay, live]} match={{ currentCycle: 2, scoreboard: { number: 2 } }} /><DeliveryFeed balls={[history, replay, live]} /></>)
    expect(html).toContain('delivery-over">19.6')
    expect((html.match(/delivery-over">0\.1/g) ?? [])).toHaveLength(2)
    expect(html).toContain('Cycle 1 <span>·</span> Innings 2')
    expect(html).toContain('Cycle 2 <span>·</span> Innings 1')
    expect(html).toContain('Cycle 2 <span>·</span> Innings 2')
    const currentOver = html.match(/aria-label="Deliveries in over 1">([\s\S]*?)<\/div>/)?.[1]
    expect(currentOver).toContain('>2</span>')
    expect(currentOver).not.toContain('>4</span>')
    expect(currentOver).not.toContain('>6</span>')
  })

  it('shows an explicit empty delivery-history state', () => {
    expect(render(<DeliveryFeed balls={[]} />)).toContain('No deliveries have been recorded for this match yet.')
  })

  it('starts with 15 recent deliveries and offers a way to reveal the rest of the retained history', () => {
    const history = Array.from({ length: 60 }, (_value, index) => ({
      ...demoBalls[0],
      seq: index + 1,
      over: Math.floor(index / 6) + 1,
    }))
    const html = render(<DeliveryFeed balls={history} />)
    expect((html.match(/class="delivery-item/g) ?? [])).toHaveLength(15)
    expect(html).toContain('data-seq="60"')
    expect(html).toContain('data-seq="46"')
    expect(html).not.toContain('data-seq="45"')
    expect(html).toContain('Load more deliveries')
    expect(html).not.toContain('35 remaining')
    expect(html).not.toContain('15 of 50')
  })

  it('makes the Live panel useful without another request and offers full commentary navigation', () => {
    const html = render(<CurrentOver balls={demoBalls} match={demoMatch} onViewCommentary={() => {}} />)
    expect(html).toContain('Over runs')
    expect(html).toContain('Latest deliveries')
    expect(html).toContain('Latest three deliveries')
    expect((html.match(/class="latest-delivery-copy"/g) ?? [])).toHaveLength(3)
    expect(html).toContain('View full commentary')
    for (const event of demoBalls.slice(-3)) {
      expect(html).toContain(event.batsman.name)
      expect(html).toContain(event.bowler.name)
    }
  })

  it('shows one persisted completion summary between the prior final ball and the next cycle', () => {
    const priorFirst = { ...demoMatch.innings[0], cycle: 1, status: 'completed', overs: '20.0' }
    const priorSecond = { ...demoMatch.innings[1], cycle: 1, status: 'completed', runs: 151, wickets: 10, overs: '19.0' }
    const currentFirst = { ...demoMatch.innings[0], id: 21, cycle: 2, runs: 0, wickets: 0, legalBalls: 0, overs: '0.0' }
    const match = {
      ...demoMatch,
      currentCycle: 2,
      innings: [currentFirst],
      scoreboard: { ...demoMatch.scoreboard, id: 21, cycle: 2, number: 1, runs: 0, wickets: 0, legalBalls: 0, overs: '0.0', target: null },
      recentCycleSummaries: [
        { cycle: 1, status: 'completed', result: 'India won by 17 runs', completedAt: '2026-12-22T12:00:00.000Z', innings: [priorFirst, priorSecond] },
        { cycle: 1, status: 'completed', result: 'India won by 17 runs', completedAt: '2026-12-22T12:00:00.000Z', innings: [priorFirst, priorSecond] },
      ],
    }
    const previousFinal = { ...demoBalls[0], seq: 10, cycle: 1, innings: 2, over: 20, ball: 6, runs: 0, totalRuns: 151, totalWickets: 10 }
    const currentFirstBall = { ...demoBalls[0], seq: 11, cycle: 2, innings: 1, over: 1, ball: 1, runs: 1, totalRuns: 1, totalWickets: 0 }
    const html = render(<><CurrentOver match={match} balls={[previousFinal, currentFirstBall]} /><DeliveryFeed match={match} balls={[previousFinal, currentFirstBall]} /></>)

    const nextDeliveryIndex = html.indexOf('data-seq="11"')
    const newMatchIndex = html.indexOf('New match started')
    const resultIndex = html.indexOf('India won by 17 runs')
    const previousFinalIndex = html.indexOf('data-seq="10"')
    expect(nextDeliveryIndex).toBeLessThan(newMatchIndex)
    expect(newMatchIndex).toBeLessThan(resultIndex)
    expect(resultIndex).toBeLessThan(previousFinalIndex)
    expect(html.match(/lifecycle-completion/g)).toHaveLength(1)
    expect(html).toContain('India 168/7')
    expect(html).toContain('AUS</b> 151/10')
    expect(html).toContain('20.0 ov')
    expect(html).toContain('19.0 ov')
    expect(html).toContain('Current over')
    const currentOver = html.match(/aria-label="Deliveries in over 1">([\s\S]*?)<\/div>/)?.[1]
    expect(currentOver).toContain('>Nb</span>')
    expect(currentOver).not.toContain('>4</span>')
  })

  it('renders persisted innings highlights with their AI or fallback source', () => {
    const summary = {
      matchId: 'demo', cycle: 3, innings: 1,
      highlights: ['India finished on 168/8.', 'Asha Batter led the scoring with 50 runs.', 'Ravi Bowler took 3 wickets.'],
      source: 'fallback', fallbackReason: 'provider_unavailable', generatedAt: '2026-12-24T12:00:00.000Z',
    }
    const html = render(<DeliveryFeed balls={[]} match={demoMatch} inningsSummaries={[summary]} />)
    expect(html).toContain('Data-based fallback')
    expect(html).toContain('India finished on 168/8.')
    expect(html).toContain('Asha Batter led the scoring with 50 runs.')
    expect(html).toContain('Ravi Bowler took 3 wickets.')
    expect(html.match(/<li>Asha Batter|<li>India finished|<li>Ravi Bowler/g)).toHaveLength(3)
  })

  it('places the innings summary between second-innings and first-innings deliveries', () => {
    const first = { ...demoMatch.innings[0], cycle: 1, status: 'completed', runs: 168, wickets: 7, overs: '20.0' }
    const second = { ...demoMatch.innings[1], cycle: 1, status: 'live', runs: 0, wickets: 0, overs: '0.0', target: 169 }
    const match = { ...demoMatch, innings: [first, second], scoreboard: { ...demoMatch.scoreboard, number: 2, runs: 0, legalBalls: 0, target: 169 } }
    const firstFinal = { ...demoBalls[0], seq: 10, cycle: 1, innings: 1, over: 20, ball: 6 }
    const secondStart = { ...demoBalls[0], seq: 11, cycle: 1, innings: 2, over: 1, ball: 1 }
    const html = render(<><CurrentOver match={match} balls={[firstFinal, secondStart]} /><DeliveryFeed match={match} balls={[firstFinal, secondStart]} /></>)

    expect(html.indexOf('data-seq="11"')).toBeLessThan(html.indexOf('Innings 1 complete'))
    expect(html.indexOf('Innings 1 complete')).toBeLessThan(html.indexOf('data-seq="10"'))
    expect(html).toContain('Target 169')
    expect(html).toContain('Australia to chase')
  })

  it('renders loading, empty, error, and retry states accessibly', () => {
    expect(render(<MessagePanel kind="loading" />)).toContain('aria-live="polite"')
    const loadingMatches = render(<MemoryRouter><MatchesPage matches={[]} state="loading" /></MemoryRouter>)
    expect(loadingMatches).toContain('aria-label="Loading matches"')
    const loadingDetail = render(<MemoryRouter><MatchDetailView status="loading" /></MemoryRouter>)
    expect(loadingDetail).toContain('aria-label="Loading match centre"')
    const empty = render(<MemoryRouter><MatchesPage matches={[]} state="ready" /></MemoryRouter>)
    expect(empty).toContain('There are no persisted matches')
    const failed = render(<MemoryRouter><MatchesPage matches={[]} state="error" error={new Error('Backend unavailable')} retry={() => {}} /></MemoryRouter>)
    expect(failed).toContain('Backend unavailable')
    expect(failed).toContain('Retry')
    expect(render(<MessagePanel kind="error">Try again.</MessagePanel>)).toContain('Try again.')
  })

  it('shows the saved scorecard offline and disables network actions', () => {
    const html = render(<MemoryRouter><MatchDetailView
      match={demoMatch} scorecard={demoScorecard} balls={[]} status="disconnected"
      isOnline={false} cacheUpdatedAt="2026-12-27T12:00:00.000Z"
    /></MemoryRouter>)

    expect(html).toContain('Offline — Last updated at')
    expect(html).toContain('Network actions are unavailable until you reconnect.')
    expect(html).toMatch(/class="ask-action" type="submit" disabled/)
    expect(html).toMatch(/class="chat-auth-form"[\s\S]*?<button type="submit" disabled/)
  })

  it('shows only the immediate previous result in both panels for ten seconds, independent of live play', () => {
    function panels(age, cycle = 1) {
      const previous = { cycle, status: 'completed', result: 'India won by 17 runs',
        completedAt: new Date(Date.now() - age).toISOString(), innings: [] }
      const match = { ...demoMatch, currentCycle: 2, recentCycleSummaries: [previous] }
      return render(<><Scoreboard match={match} scorecard={demoScorecard} /><DeliveryFeed match={match} balls={[]} /></>)
    }
    const html = panels(5_000)
    expect(html).toContain('Live scoreboard')
    expect(html.match(/Previous match · Cycle 1/g)).toHaveLength(2)
    expect(html.match(/<strong>India won by 17 runs<\/strong>/g)).toHaveLength(2)
    expect(panels(10_000)).not.toContain('previous-result')
    expect(panels(1_000, 0)).not.toContain('previous-result')
  })

  it('renders completed match state and its result', () => {
    const match = { ...matchDetailFixtures.get('demo-classic'), nextCycleAt: new Date().toISOString() }
    const scorecard = scorecardFixtures.get('demo-classic')
    const html = render(<Scoreboard match={match} scorecard={scorecard} connectionStatus="connected" />)
    expect(html).toContain('Match completed')
    expect(html).toContain('Final scoreboard')
    expect(html).not.toContain('Next match starts in')
    expect(html).toContain('India won by 17 runs')
    expect(html).toContain('India won by 17 runs')
    expect(html).toContain('168/7')
    expect(html).toContain('151/10')
    expect(html).not.toContain('Required rate')
    expect(html).not.toContain('Current run rate')
  })

  it('renders a tied match as completed with both final scores', () => {
    const match = { ...matchDetailFixtures.get('demo-classic'), status: 'completed', scoreboard: {
      ...matchDetailFixtures.get('demo-classic').scoreboard, result: 'Match tied', runs: 168, wickets: 8,
    } }
    const originalScorecard = scorecardFixtures.get('demo-classic')
    const scorecard = { ...originalScorecard, innings: originalScorecard.innings.map((innings) =>
      ({ ...innings, runs: 168, wickets: 8 })) }
    const html = render(<Scoreboard match={match} scorecard={scorecard} connectionStatus="connected" />)

    expect(html).toContain('Match completed')
    expect(html).toContain('Match tied')
    expect(html).toContain('168/8')
    expect(html).toContain('168/8')
  })

  it('does not show a chase target or required rate after an all-out result', () => {
    const base = matchDetailFixtures.get('demo-classic')
    const match = { ...base, status: 'completed', scoreboard: {
      ...base.scoreboard, runs: 100, wickets: 10, legalBalls: 60, overs: '10.0', result: 'India won by 20 runs',
    } }
    const html = render(<Scoreboard match={match} scorecard={scorecardFixtures.get('demo-classic')} connectionStatus="connected" />)

    expect(html).toContain('India won by 20 runs')
    expect(html).not.toContain('Required rate')
    expect(html).not.toContain('runs needed from')
    expect(html).not.toContain('>Target</span>')
    expect(html).not.toContain('Current run rate')
    expect(html).not.toContain('Australia batting')
  })

  it('renders backend data and a useful invalid route fallback', () => {
    const listHtml = render(<MemoryRouter initialEntries={['/matches']}><MatchesPage matches={matchListFixture.matches} state="ready" /></MemoryRouter>)
    expect(listHtml).toContain('Live cricket, in full.')
    expect(listHtml).toContain('demo-classic')
    expect(listHtml).not.toContain('Fixture data')

    const detailHtml = render(
      <MemoryRouter initialEntries={['/matches/demo']}>
        <Routes><Route path="/matches/:id" element={<MatchDetailView match={demoMatch} scorecard={demoScorecard} balls={demoBalls} status="connected" />} /></Routes>
      </MemoryRouter>,
    )
    expect(detailHtml).toContain('Live scoreboard')
    expect(detailHtml).toContain('Scorecard')
    expect(detailHtml).toContain('Ball-by-ball')
    expect(detailHtml).toContain('Match detail views')
    expect(detailHtml).toContain('aria-pressed="true"')
    expect(detailHtml).toContain('aria-controls="match-panel-commentary"')
    expect(detailHtml).toContain('Stream connected')

    const missingHtml = render(<MemoryRouter initialEntries={['/not-a-match']}><AppRoutes /></MemoryRouter>)
    expect(missingHtml).toContain('Page not found')
    expect(missingHtml).toContain('Return to matches')
  })
})
