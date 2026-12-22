import { ArrowLeft, ShieldCheck } from 'lucide-react'
import { Link, useParams } from 'react-router-dom'
import { DeliveryFeed } from '../components/DeliveryFeed.jsx'
import { Scorecard } from '../components/ScorecardTables.jsx'
import { Scoreboard } from '../components/Scoreboard.jsx'
import { MessagePanel, StatusIndicator } from '../components/StatusIndicator.jsx'

export function MatchDetailPage({ matches, scorecards, ballHistory }) {
  const { id } = useParams()
  const match = matches.get(id)
  const scorecard = scorecards.get(id)

  if (!match || !scorecard) {
    return (
      <main className="page-shell detail-page" id="main-content">
        <Link className="back-link" to="/matches"><ArrowLeft size={16} aria-hidden="true" /> All matches</Link>
        <MessagePanel kind="error" title="Match not found">
          This match is not included in the current fixture preview.
        </MessagePanel>
      </main>
    )
  }

  const balls = ballHistory.get(id) ?? []
  return (
    <main className="page-shell detail-page" id="main-content">
      <div className="breadcrumb-row">
        <Link className="back-link" to="/matches"><ArrowLeft size={16} aria-hidden="true" /> All matches</Link>
        <span className="breadcrumb-divider">/</span>
        <span>{match.teamA.code} vs {match.teamB.code}</span>
      </div>

      <section className="detail-title-row">
        <div>
          <p className="eyebrow">INDIA AI OPEN <span>·</span> MATCH CENTRE</p>
          <h1>{match.teamA.name} <span className="title-vs">vs</span> {match.teamB.name}</h1>
          <p className="page-lede">A ball-by-ball view of the match.</p>
        </div>
        <div className="detail-title-status">
          <StatusIndicator status="fixture" />
          <span className="fixture-code"><ShieldCheck size={15} aria-hidden="true" /> Contract-shaped fixture</span>
        </div>
      </section>

      <Scoreboard match={match} scorecard={scorecard} />

      <div className="detail-columns">
        <div className="detail-main-column">
          <Scorecard scorecard={scorecard} />
        </div>
        <aside className="detail-side-column" aria-label="Match updates">
          <DeliveryFeed balls={balls} />
          <section className="connection-note" aria-labelledby="connection-note-heading">
            <div className="connection-note-top"><span className="connection-note-icon"><ShieldCheck size={16} aria-hidden="true" /></span><span>PHASE 2.5 INTEGRATION</span></div>
            <h2 id="connection-note-heading">Live connection is not active</h2>
            <p>The reusable sequence-aware WebSocket client is tested separately. This fixture screen does not open a backend connection.</p>
            <div className="connection-note-state"><span className="connection-state-dot" /> Fixture preview <span className="connection-line" /> No socket</div>
          </section>
        </aside>
      </div>
    </main>
  )
}

