import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { DeliveryFeed } from './DeliveryFeed.jsx'
import { MatchCard } from './MatchCard.jsx'
import { Scorecard } from './ScorecardTables.jsx'
import { Scoreboard } from './Scoreboard.jsx'
import { MessagePanel } from './StatusIndicator.jsx'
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
  it('renders a persisted match card with live status and a match-specific link', () => {
    const html = render(<MemoryRouter><MatchCard match={demoMatch} /></MemoryRouter>)
    expect(html).toContain('Cycle 1')
    expect(html).toContain('27 needed')
    expect(html).toContain('href="/matches/demo"')
    expect(html).toContain('India')
    expect(html).toContain('Australia')
    expect(html).not.toContain('Preview fixture')
  })

  it('renders current innings score, both innings, target, and required rate', () => {
    const html = render(<Scoreboard match={demoMatch} scorecard={demoScorecard} connectionStatus="connected" />)
    expect(html).toContain('142/5')
    expect(html).toContain('16.3')
    expect(html).toContain('27 runs needed from 21 legal balls')
    expect(html).toContain('Required rate')
    expect(html).toContain('7.71')
    expect(html).toContain('IND')
    expect(html).toContain('AUS')
    expect(html).toContain('Cycle 1')
    expect(html).toContain('Connected')
  })

  it('renders accessible batting and bowling tables without inventing dismissals', () => {
    const html = render(<Scorecard scorecard={demoScorecard} />)
    expect(html).toContain('<table')
    expect(html).toContain('aria-label="Australia batting scorecard"')
    expect(html).toContain('>SR<')
    expect(html).toContain('Economy')
    expect(html).toContain('Dismissal types and a definitive did-not-bat flag are not included')
    expect(html).toContain('No balls faced')
  })

  it('renders the current over with illegal deliveries and feed outcomes', () => {
    const html = render(<DeliveryFeed balls={demoBalls} />)
    expect(html).toContain('Current over')
    expect(html).toContain('WIDE')
    expect(html).toContain('NO BALL')
    expect(html).toContain('Wicket')
    expect(html).toContain('Steve Smith')
    expect(html).toContain('data-seq="141"')
  })

  it('displays cricket delivery notation while keeping the current-over heading ordinal', () => {
    const deliveries = [
      { ...demoBalls[0], seq: 1, cycle: 1, innings: 1, over: 1, ball: 1 },
      { ...demoBalls[0], seq: 6, cycle: 1, innings: 1, over: 1, ball: 6 },
      { ...demoBalls[0], seq: 7, cycle: 1, innings: 1, over: 2, ball: 1 },
      { ...demoBalls[0], seq: 120, cycle: 1, innings: 2, over: 20, ball: 6 },
    ]
    const html = render(<DeliveryFeed balls={deliveries} />)
    expect(html).toContain('Current over <strong>20</strong>')
    expect(html).toContain('delivery-over">0.1')
    expect(html).toContain('delivery-over">0.6')
    expect(html).toContain('delivery-over">1.1')
    expect(html).toContain('delivery-over">19.6')
  })

  it('starts a new innings and cycle at 0.1 while applying the same formatter to history and stream events', () => {
    const history = { ...demoBalls[0], seq: 10, cycle: 1, innings: 2, over: 20, ball: 6, runs: 4, batRuns: 4, extraType: null, isWicket: false }
    const replay = { ...demoBalls[0], seq: 11, cycle: 2, innings: 1, over: 1, ball: 1, runs: 6, batRuns: 6, extraType: null, isWicket: false }
    const live = { ...demoBalls[0], seq: 12, cycle: 2, innings: 2, over: 1, ball: 1, runs: 2, batRuns: 2, extraType: null, isWicket: false }
    const html = render(<DeliveryFeed balls={[history, replay, live]} />)
    expect(html).toContain('delivery-over">19.6')
    expect((html.match(/delivery-over">0\.1/g) ?? [])).toHaveLength(2)
    expect(html).toContain('Cycle 1 <span>·</span> Innings 2')
    expect(html).toContain('Cycle 2 <span>·</span> Innings 1')
    expect(html).toContain('Cycle 2 <span>·</span> Innings 2')
    const currentOver = html.match(/class="current-over-balls">([\s\S]*?)<\/div>/)?.[1]
    expect(currentOver).toContain('>2</span>')
    expect(currentOver).not.toContain('>4</span>')
    expect(currentOver).not.toContain('>6</span>')
  })

  it('shows an explicit empty delivery-history state', () => {
    expect(render(<DeliveryFeed balls={[]} />)).toContain('No deliveries have been recorded for this match yet.')
  })

  it('bounds the rendered feed to the newest 50 deliveries', () => {
    const history = Array.from({ length: 60 }, (_value, index) => ({
      ...demoBalls[0],
      seq: index + 1,
      over: Math.floor(index / 6) + 1,
    }))
    const html = render(<DeliveryFeed balls={history} />)
    expect((html.match(/class="delivery-item/g) ?? [])).toHaveLength(50)
    expect(html).toContain('data-seq="60"')
    expect(html).not.toContain('data-seq="10"')
    expect(html).toContain('data-seq="11"')
  })

  it('renders loading, empty, error, and retry states accessibly', () => {
    expect(render(<MessagePanel kind="loading" />)).toContain('aria-live="polite"')
    const empty = render(<MemoryRouter><MatchesPage matches={[]} state="ready" /></MemoryRouter>)
    expect(empty).toContain('There are no persisted matches')
    const failed = render(<MemoryRouter><MatchesPage matches={[]} state="error" error={new Error('Backend unavailable')} retry={() => {}} /></MemoryRouter>)
    expect(failed).toContain('Backend unavailable')
    expect(failed).toContain('Retry')
    expect(render(<MessagePanel kind="error">Try again.</MessagePanel>)).toContain('Try again.')
  })

  it('renders completed match state and its result', () => {
    const match = matchDetailFixtures.get('demo-classic')
    const scorecard = scorecardFixtures.get('demo-classic')
    const html = render(<Scoreboard match={match} scorecard={scorecard} connectionStatus="connected" />)
    expect(html).toContain('Completed')
    expect(html).toContain('Final scoreboard')
    expect(html).toContain('India won by 17 runs')
    expect(html).toContain('168/7')
    expect(html).toContain('151/10')
    expect(html).not.toContain('Required rate')
  })

  it('renders a tied match as completed with both final scores', () => {
    const match = { ...matchDetailFixtures.get('demo-classic'), status: 'completed', scoreboard: {
      ...matchDetailFixtures.get('demo-classic').scoreboard, result: 'Match tied', runs: 168, wickets: 8,
    } }
    const originalScorecard = scorecardFixtures.get('demo-classic')
    const scorecard = { ...originalScorecard, innings: originalScorecard.innings.map((innings) =>
      ({ ...innings, runs: 168, wickets: 8 })) }
    const html = render(<Scoreboard match={match} scorecard={scorecard} connectionStatus="connected" />)

    expect(html).toContain('Completed')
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
    expect(html).not.toContain('Australia batting')
  })

  it('renders backend data and a useful invalid route fallback', () => {
    const listHtml = render(<MemoryRouter initialEntries={['/matches']}><MatchesPage matches={matchListFixture.matches} state="ready" /></MemoryRouter>)
    expect(listHtml).toContain('Follow every ball.')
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
    expect(detailHtml).toContain('Live stream synchronized')

    const missingHtml = render(<MemoryRouter initialEntries={['/not-a-match']}><AppRoutes /></MemoryRouter>)
    expect(missingHtml).toContain('Page not found')
    expect(missingHtml).toContain('Return to matches')
  })
})
