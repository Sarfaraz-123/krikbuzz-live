import { ArrowUpRight, Clock3 } from 'lucide-react'
import { Link } from 'react-router-dom'
import { chaseSummary } from '../lib/cricket.js'
import { StatusIndicator } from './StatusIndicator.jsx'

export function MatchCard({ match }) {
  const chase = chaseSummary(match.scoreboard)
  const summary = match.status === 'completed'
    ? (match.scoreboard?.result ?? 'Match completed')
    : chase
      ? `${chase.runsRequired} needed · ${chase.legalBallsRemaining} legal balls left`
      : 'Match in progress'

  return (
    <article className="match-card">
      <div className="match-card-topline">
        <span className="match-cycle">Cycle {match.currentCycle}</span>
        <StatusIndicator status={match.status} compact />
      </div>
      <Link
        className="match-card-link"
        to={`/matches/${encodeURIComponent(match.id)}`}
        aria-label={`View ${match.teamA.name} versus ${match.teamB.name}`}
      >
        <div className="match-card-teams">
          <div className="team-line">
            <span className="team-monogram" aria-hidden="true">{match.teamA.code.slice(0, 1)}</span>
            <span className="team-name">{match.teamA.name}</span>
            <span className="team-code">{match.teamA.code}</span>
          </div>
          <div className="team-line">
            <span className="team-monogram team-monogram-alt" aria-hidden="true">{match.teamB.code.slice(0, 1)}</span>
            <span className="team-name">{match.teamB.name}</span>
            <span className="team-code">{match.teamB.code}</span>
          </div>
        </div>
        <div className="match-card-score">
          {match.scoreboard ? (
            <>
              <strong>{match.scoreboard.runs}/{match.scoreboard.wickets}</strong>
              <span>{match.scoreboard.overs} overs</span>
            </>
          ) : <span>Score not available</span>}
        </div>
        <div className="match-card-summary">
          <Clock3 size={15} aria-hidden="true" />
        <span>{summary}</span>
          <ArrowUpRight className="match-card-arrow" size={18} aria-hidden="true" />
        </div>
      </Link>
    </article>
  )
}

