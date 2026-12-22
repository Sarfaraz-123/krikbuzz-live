import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { DeliveryFeed } from './DeliveryFeed.jsx'
import { MatchCard } from './MatchCard.jsx'
import { Scorecard } from './ScorecardTables.jsx'
import { Scoreboard } from './Scoreboard.jsx'
import { MessagePanel } from './StatusIndicator.jsx'
import { ballHistoryFixture, matchDetailFixtures, matchListFixture, scorecardFixtures } from '../data/fixtures.js'
import { MatchDetailPage } from '../pages/MatchDetailPage.jsx'
import { MatchesPage } from '../pages/MatchesPage.jsx'
import { AppRoutes } from '../App.jsx'

const demoMatch = matchDetailFixtures.get('demo')
const demoScorecard = scorecardFixtures.get('demo')

function render(element) {
  return renderToStaticMarkup(element)
}

describe('fixture-backed match-centre components', () => {
  it('renders match cards with fixture transparency and working detail links', () => {
    const html = render(<MemoryRouter><MatchCard match={demoMatch} /></MemoryRouter>)
    expect(html).toContain('Preview fixture')
    expect(html).toContain('27 needed')
    expect(html).toContain('href="/matches/demo"')
    expect(html).toContain('India')
    expect(html).toContain('Australia')
  })

  it('renders current innings score, both innings, target, and required rate', () => {
    const html = render(<Scoreboard match={demoMatch} scorecard={demoScorecard} />)
    expect(html).toContain('142/5')
    expect(html).toContain('16.3')
    expect(html).toContain('27 runs needed from 21 legal balls')
    expect(html).toContain('Required rate')
    expect(html).toContain('7.71')
    expect(html).toContain('IND')
    expect(html).toContain('AUS')
    expect(html).toContain('Cycle 1')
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

  it('renders boundaries, wides, no-balls, and wickets as deterministic feed text', () => {
    const html = render(<DeliveryFeed balls={ballHistoryFixture.balls} />)
    expect(html).toContain('Four')
    expect(html).toContain('WIDE')
    expect(html).toContain('NO BALL')
    expect(html).toContain('Wicket')
    expect(html).toContain('Steve Smith')
  })

  it('shows an explicit empty delivery-history state', () => {
    expect(render(<DeliveryFeed balls={[]} />)).toContain('No delivery history in this fixture.')
  })

  it('bounds the rendered feed to the newest 50 deliveries', () => {
    const history = Array.from({ length: 60 }, (_value, index) => ({
      ...ballHistoryFixture.balls[0],
      seq: index + 1,
    }))
    const html = render(<DeliveryFeed balls={history} />)
    expect((html.match(/class="delivery-item/g) ?? [])).toHaveLength(50)
    expect(html).toContain('data-seq="60"')
    expect(html).not.toContain('data-seq="10"')
    expect(html).toContain('data-seq="11"')
  })

  it('renders loading, empty, and error states accessibly', () => {
    expect(render(<MessagePanel kind="loading" />)).toContain('aria-live="polite"')
    expect(render(<MemoryRouter><MatchesPage matches={[]} /></MemoryRouter>)).toContain('There are no fixture matches to display')
    expect(render(<MessagePanel kind="error">Try again.</MessagePanel>)).toContain('Try again.')
  })

  it('renders completed match state and its result', () => {
    const match = matchDetailFixtures.get('demo-classic')
    const scorecard = scorecardFixtures.get('demo-classic')
    const html = render(<Scoreboard match={match} scorecard={scorecard} />)
    expect(html).toContain('Completed')
    expect(html).toContain('India won by 17 runs')
    expect(html).not.toContain('Required rate')
  })

  it('renders listing, match detail, and a useful invalid route fallback', () => {
    const listHtml = render(<MemoryRouter initialEntries={['/matches']}><MatchesPage matches={matchListFixture.matches} /></MemoryRouter>)
    expect(listHtml).toContain('Follow every ball.')
    expect(listHtml).toContain('demo-classic')

    const detailHtml = render(
      <MemoryRouter initialEntries={['/matches/demo']}>
        <Routes><Route path="/matches/:id" element={<MatchDetailPage matches={matchDetailFixtures} scorecards={scorecardFixtures} ballHistory={new Map([['demo', ballHistoryFixture.balls]])} />} /></Routes>
      </MemoryRouter>,
    )
    expect(detailHtml).toContain('Live scoreboard')
    expect(detailHtml).toContain('Scorecard')
    expect(detailHtml).toContain('Ball-by-ball')
    expect(detailHtml).toContain('Live connection is not active')

    const missingHtml = render(<MemoryRouter initialEntries={['/not-a-match']}><AppRoutes /></MemoryRouter>)
    expect(missingHtml).toContain('Page not found')
    expect(missingHtml).toContain('Return to matches')
  })
})

