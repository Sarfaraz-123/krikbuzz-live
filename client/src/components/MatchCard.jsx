import { ArrowUpRight } from 'lucide-react'
import { Link } from 'react-router-dom'
import { chaseSummary } from '../lib/cricket.js'
import { StatusIndicator } from './StatusIndicator.jsx'

function teamScore(match, team) {
  const current = match.scoreboard
  if (!current) return { value: 'Score unavailable', detail: '' }
  if (current.battingTeam?.id === team.id) {
    return { value: `${current.runs}/${current.wickets}`, detail: `${current.overs} overs`, active: match.status === 'live' }
  }
  if (match.status === 'completed') return { value: 'See final scorecard', detail: '' }
  if (current.number === 1) return { value: 'Yet to bat', detail: '' }
  if (Number.isSafeInteger(current.target)) return { value: `Target ${current.target}`, detail: '' }
  return { value: 'Innings details', detail: 'Open match' }
}

function matchSummary(match, chase) {
  if (match.status === 'completed') return match.scoreboard?.result ?? 'Match completed'
  if (chase) {
    const team = match.scoreboard.battingTeam.name
    const runs = chase.runsRequired
    const balls = chase.legalBallsRemaining
    return `${team} need ${runs} ${runs === 1 ? 'run' : 'runs'} from ${balls} balls`
  }
  if (match.scoreboard?.number === 1) return `${match.scoreboard.battingTeam.name} batting first`
  return 'Match in progress'
}

export function MatchCard({ match }) {
  const chase = match.status === 'live' ? chaseSummary(match.scoreboard) : null
  return (
    <article className="match-card">
      <div className="match-card-topline">
        <span className="match-cycle">Cycle {match.currentCycle}</span>
        <StatusIndicator status={match.status} compact />
      </div>
      <Link className="match-card-link" to={`/matches/${encodeURIComponent(match.id)}`} aria-label={`Open ${match.teamA.name} versus ${match.teamB.name} match centre`}>
        <div className="match-card-teams">
          {[match.teamA, match.teamB].map((team) => {
            const score = teamScore(match, team)
            return (
              <div className={`team-line${score.active ? ' team-line-active' : ''}`} key={team.id}>
                <span className="team-monogram" aria-hidden="true">{team.code}</span>
                <span className="team-name-block">
                  <strong className="team-name">{team.name}</strong>
                  {score.active && <small>Batting</small>}
                </span>
                <span className="team-score-block">
                  <strong>{score.value}</strong>
                  {score.detail && <small>{score.detail}</small>}
                </span>
              </div>
            )
          })}
        </div>
        <div className="match-card-footer">
          <span>{matchSummary(match, chase)}</span>
          <span className="open-match">Open match <ArrowUpRight size={16} aria-hidden="true" /></span>
        </div>
      </Link>
    </article>
  )
}
