import { ArrowRight, CircleDot, Flag, Gauge } from 'lucide-react'
import { chaseSummary } from '../lib/cricket.js'
import { StatusIndicator } from './StatusIndicator.jsx'

function TeamScore({ team, innings, active }) {
  if (!innings) {
    return (
      <div className="team-score team-score-empty">
        <span className="team-score-identity"><span>{team.code}</span><small>{team.name}</small></span>
        <span className="team-score-value">Yet to bat</span>
      </div>
    )
  }
  return (
    <div className={`team-score${active ? ' team-score-active' : ''}`}>
      <span className="team-score-identity">
        <span>{team.code}</span>
        <small>{team.name}</small>
      </span>
      <strong className="team-score-value">{innings.runs}/{innings.wickets}</strong>
      <span className="team-score-overs">{innings.overs} <small>overs</small></span>
    </div>
  )
}

export function Scoreboard({ match, scorecard, connectionStatus = 'disconnected' }) {
  const current = match.scoreboard
  const finished = match.status === 'completed'
  const chase = finished ? null : chaseSummary(current)
  const inningsByTeam = new Map(scorecard.innings.map((innings) => [innings.battingTeam.id, innings]))

  return (
    <section className="scoreboard panel" aria-labelledby="scoreboard-heading">
      <div className="section-heading scoreboard-heading-row">
        <div>
          <p className="eyebrow">MATCH CENTRE <span>·</span> CYCLE {match.currentCycle}</p>
          <h2 id="scoreboard-heading">{finished ? 'Final scoreboard' : 'Live scoreboard'}</h2>
        </div>
        <StatusIndicator status={finished ? 'completed' : connectionStatus} />
      </div>

      <div className="match-score-layout">
        <div className="match-score-main">
          <p className="innings-label">{current?.number === 2 ? '2nd' : '1st'} innings <span>·</span> {current?.battingTeam.name}{finished ? '' : ' batting'}</p>
          <div className="hero-scoreline">
            <div>
              <span className="hero-team-code">{current?.battingTeam.code ?? '—'}</span>
              <strong>{current ? `${current.runs}/${current.wickets}` : '—'}</strong>
            </div>
            <span className="hero-overs">{current?.overs ?? '—'} <span>overs</span></span>
          </div>
          <p className="score-result" aria-live="polite">
            {finished ? current?.result || 'Match completed' : chase
              ? `${chase.runsRequired} runs needed from ${chase.legalBallsRemaining} legal balls`
              : 'Match in progress'}
          </p>
        </div>

        <div className="score-metrics" aria-label="Current innings statistics">
          <div className="metric">
            <Gauge size={17} aria-hidden="true" />
            <span>Current run rate</span>
            <strong>{current?.runRate?.toFixed(2) ?? '—'}</strong>
          </div>
          {chase && (
            <>
              <div className="metric">
                <Flag size={17} aria-hidden="true" />
                <span>Target</span>
                <strong>{current.target}</strong>
              </div>
              <div className="metric">
                <ArrowRight size={17} aria-hidden="true" />
                <span>Required rate</span>
                <strong>{chase.requiredRunRate?.toFixed(2) ?? '—'}</strong>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="innings-comparison" aria-label="Both teams innings scores">
        {[match.teamA, match.teamB].map((team) => {
          const innings = inningsByTeam.get(team.id)
          return <TeamScore key={team.id} team={team} innings={innings} active={innings?.id === current?.id} />
        })}
      </div>

      <div className="scoreboard-footnote">
        <span><CircleDot size={14} aria-hidden="true" /> Sequence {match.lastSeq}</span>
        <span>Innings {current?.number ?? '—'} <span className="dot-divider">·</span> Cycle {current?.cycle ?? match.currentCycle}</span>
      </div>
    </section>
  )
}

