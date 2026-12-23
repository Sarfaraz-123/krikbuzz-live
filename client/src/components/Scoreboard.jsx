import { useEffect, useState } from 'react'
import { ArrowRight, CircleDot, Flag, Gauge, Trophy } from 'lucide-react'
import { chaseSummary } from '../lib/cricket.js'
import { StatusIndicator } from './StatusIndicator.jsx'

const streamLabels = {
  connecting: 'Stream connecting',
  synchronizing: 'Stream syncing',
  connected: 'Stream connected',
  reconnecting: 'Stream reconnecting',
  disconnected: 'Stream disconnected',
  error: 'Stream error',
}

function TeamScore({ team, innings, active }) {
  return (
    <div className={`team-score${active ? ' team-score-active' : ''}${!innings ? ' team-score-empty' : ''}`}>
      <span className="team-score-mark" aria-hidden="true">{team.code}</span>
      <span className="team-score-identity">
        <strong>{team.name}</strong>
      </span>
      {innings ? (
        <>
          <strong className="team-score-value">{innings.runs}/{innings.wickets}</strong>
          <span className="team-score-overs">{innings.overs} <small>overs</small></span>
        </>
      ) : <span className="team-score-value">Yet to bat</span>}
    </div>
  )
}

function useCycleCountdown(nextCycleAt, finished) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!finished || !nextCycleAt) return undefined
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [finished, nextCycleAt])

  if (!finished || !nextCycleAt) return null
  const deadline = Date.parse(nextCycleAt)
  if (!Number.isFinite(deadline)) return null
  return Math.max(0, Math.ceil((deadline - now) / 1_000))
}

function Metric({ icon: Icon, label, value }) {
  return (
    <div className="metric" role="group" aria-label={`${label}: ${value}`}>
      <Icon size={17} aria-hidden="true" />
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  )
}

export function Scoreboard({ match, scorecard, connectionStatus = 'disconnected' }) {
  const current = match.scoreboard
  const finished = match.status === 'completed'
  const chase = finished ? null : chaseSummary(current)
  const inningsByTeam = new Map(scorecard.innings.map((innings) => [innings.battingTeam.id, innings]))
  const countdown = useCycleCountdown(match.nextCycleAt, finished)
  const progress = chase && current.target > 0
    ? Math.min(100, (current.runs / current.target) * 100)
    : null

  return (
    <section className="scoreboard panel" aria-labelledby="scoreboard-heading">
      <div className="section-heading scoreboard-heading-row">
        <div>
          <p className="eyebrow">MATCH CENTRE <span>·</span> CYCLE {match.currentCycle}</p>
          <h2 id="scoreboard-heading">{finished ? 'Final scoreboard' : 'Live scoreboard'}</h2>
        </div>
        <div className="scoreboard-statuses" aria-label="Match and stream status">
          <StatusIndicator status={finished ? 'completed' : 'live'} label={finished ? 'Match completed' : 'Match live'} compact />
          <StatusIndicator status={connectionStatus} label={streamLabels[connectionStatus] ?? `Stream ${connectionStatus}`} compact />
        </div>
      </div>

      <div className="match-score-layout">
        <div className="match-score-main">
          <p className="innings-label">
            {current?.number === 2 ? '2nd' : '1st'} innings <span>·</span> {current?.battingTeam.name}{finished ? '' : ' batting'}
          </p>
          <div className="hero-scoreline">
            <div>
              <span className="hero-team-code">{current?.battingTeam.code ?? '—'}</span>
              <strong>{current ? `${current.runs}/${current.wickets}` : '—'}</strong>
            </div>
            <span className="hero-overs">{current?.overs ?? '—'} <span>overs</span></span>
          </div>
          <p className={`score-result${finished ? ' score-result-finished' : ''}`} aria-live="polite">
            {finished && <Trophy size={17} aria-hidden="true" />}
            <span>{finished ? current?.result || 'Match completed' : chase
              ? `${current.battingTeam.name} need ${chase.runsRequired} ${chase.runsRequired === 1 ? 'run' : 'runs'} from ${chase.legalBallsRemaining} balls`
              : 'Match in progress'}</span>
          </p>
          {countdown !== null && (
            <p className="cycle-countdown" role="timer" aria-live="off">
              {countdown > 0 ? `Next match starts in ${countdown} ${countdown === 1 ? 'second' : 'seconds'}` : 'Next match starting…'}
            </p>
          )}
          {chase && progress !== null && (
            <div className="chase-progress-wrap">
              <div className="chase-progress-label"><span>Target progress</span><strong>{current.runs} / {current.target} runs</strong></div>
              <div className="chase-progress" role="progressbar" aria-label="Runs toward target" aria-valuemin="0" aria-valuemax={current.target} aria-valuenow={Math.min(current.runs, current.target)}>
                <span style={{ width: `${progress}%` }} />
              </div>
            </div>
          )}
        </div>

        {((current && !finished) || chase) && <div className={`score-metrics${!chase ? ' score-metrics-single' : ''}`} aria-label="Current innings statistics">
          {current && !finished && <Metric icon={Gauge} label="CRR · Current run rate" value={current.runRate.toFixed(2)} />}
          {chase && (
            <>
              <Metric icon={Flag} label="Target" value={current.target} />
              {chase.requiredRunRate != null && <Metric icon={ArrowRight} label="RRR · Required run rate" value={chase.requiredRunRate.toFixed(2)} />}
            </>
          )}
        </div>}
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
