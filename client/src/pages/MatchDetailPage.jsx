import { ArrowLeft, RotateCw, ShieldCheck } from 'lucide-react'
import { Link, useParams } from 'react-router-dom'
import { DeliveryFeed } from '../components/DeliveryFeed.jsx'
import { Scorecard } from '../components/ScorecardTables.jsx'
import { Scoreboard } from '../components/Scoreboard.jsx'
import { MessagePanel, StatusIndicator } from '../components/StatusIndicator.jsx'
import { useMatchSync } from '../lib/useMatchSync.js'

function RetryButton({ onRetry }) {
  return <button className="inline-retry" type="button" onClick={onRetry}><RotateCw size={14} aria-hidden="true" /> Retry connection</button>
}

export function MatchDetailView({ match, scorecard, balls = [], status, error, historyError, historyLoading, onRetry, onRetryHistory }) {
  if (!match || !scorecard) {
    const missing = error?.status === 404
    return (
      <main className="page-shell detail-page" id="main-content">
        <Link className="back-link" to="/matches"><ArrowLeft size={16} aria-hidden="true" /> All matches</Link>
        {status === 'loading' ? <MessagePanel kind="loading" title="Loading match data" /> : (
          <MessagePanel kind="error" title={missing ? 'Match not found' : 'Match data unavailable'}>
            {error?.message ?? 'The match service did not return both match snapshots.'}
            <RetryButton onRetry={onRetry} />
          </MessagePanel>
        )}
      </main>
    )
  }

  const stale = status === 'reconnecting' || status === 'disconnected' || status === 'error'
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
          <p className="page-lede">A ball-by-ball view of the persisted match.</p>
        </div>
        <div className="detail-title-status">
          <StatusIndicator status={match.status === 'completed' ? 'completed' : status} />
          {stale && <span className="fixture-code"><ShieldCheck size={15} aria-hidden="true" /> Scores may be stale</span>}
          {(status === 'disconnected' || status === 'error') && <RetryButton onRetry={onRetry} />}
        </div>
      </section>

      {error && status !== 'connected' && status !== 'synchronizing' && (
        <p className="connection-warning" role="status">{error.message} Current data is retained while the connection retries.</p>
      )}
      <Scoreboard match={match} scorecard={scorecard} connectionStatus={status} />

      <div className="detail-columns">
        <div className="detail-main-column">
          <Scorecard scorecard={scorecard} />
        </div>
        <aside className="detail-side-column" aria-label="Match updates">
          <DeliveryFeed balls={balls} />
          {historyError && <p className="history-warning" role="status">Recent delivery history could not be loaded. Live deliveries will continue to appear. <button type="button" onClick={onRetryHistory}>Retry history</button></p>}
          {historyLoading && balls.length === 0 && <p className="history-loading" role="status">Loading recent delivery history…</p>}
          <section className="connection-note" aria-labelledby="connection-note-heading">
            <div className="connection-note-top"><span className="connection-note-icon"><ShieldCheck size={16} aria-hidden="true" /></span><span>LIVE MATCH SYNC</span></div>
            <h2 id="connection-note-heading">{status === 'connected' ? 'Live stream synchronized' : status === 'synchronizing' ? 'Recovering missed deliveries' : status === 'reconnecting' ? 'Reconnecting to the match' : status === 'disconnected' ? 'Live connection interrupted' : 'Connecting to the match'}</h2>
            <p>REST snapshots and ordered delivery events are merged by match sequence. The feed keeps the newest 50 deliveries.</p>
            <div className="connection-note-state"><span className={`connection-state-dot connection-dot-${status}`} /> {status} <span className="connection-line" /> sequence {match.lastSeq}</div>
          </section>
        </aside>
      </div>
    </main>
  )
}

export function MatchDetailPage(props = {}) {
  const { id } = useParams()
  const live = useMatchSync(id)
  return <MatchDetailView {...live} {...props} />
}
