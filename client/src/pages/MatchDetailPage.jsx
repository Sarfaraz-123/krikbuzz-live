import { useState } from 'react'
import { ArrowLeft, RotateCw, ShieldCheck } from 'lucide-react'
import { Link, useParams } from 'react-router-dom'
import { CurrentOver, DeliveryFeed } from '../components/DeliveryFeed.jsx'
import { Scorecard } from '../components/ScorecardTables.jsx'
import { Scoreboard } from '../components/Scoreboard.jsx'
import { MessagePanel } from '../components/StatusIndicator.jsx'
import { PredictionPanel } from '../components/PredictionPanel.jsx'
import { ChatPanel } from '../components/ChatPanel.jsx'
import { AskMatchPanel } from '../components/AskMatchPanel.jsx'
import { useMatchSync } from '../lib/useMatchSync.js'

function RetryButton({ onRetry, disabled = false }) {
  return <button className="inline-retry" type="button" onClick={onRetry} disabled={disabled}><RotateCw size={14} aria-hidden="true" /> Retry connection</button>
}

function formatUpdatedAt(value) {
  const date = new Date(value)
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
    : 'time unavailable'
}

function MatchDetailSkeleton() {
  return (
    <div className="detail-skeleton" role="status" aria-label="Loading match centre">
      <div className="skeleton-breadcrumb" aria-hidden="true" />
      <div className="skeleton-scoreboard" aria-hidden="true"><span /><span /><span /><span /><div><i /><i /><i /></div></div>
      <div className="skeleton-panels" aria-hidden="true"><span /><span /></div>
    </div>
  )
}

export function MatchDetailView({ match, scorecard, balls = [], status, error, historyError, historyLoading, syncVersion = 0, leaderboardUpdate = null, session, isOnline = true, cacheUpdatedAt, onRetry, onRetryHistory }) {
  const [activeView, setActiveView] = useState('live')
  const offline = !isOnline
  if (!match || !scorecard) {
    const missing = error?.status === 404
    return (
      <main className="page-shell detail-page" id="main-content">
        <Link className="back-link" to="/matches"><ArrowLeft size={16} aria-hidden="true" /> All matches</Link>
        {status === 'loading' ? <MatchDetailSkeleton /> : (
          <MessagePanel kind="error" title={missing ? 'Match not found' : 'Match data unavailable'}>
            {error?.message ?? 'The match service did not return both match snapshots.'}
            <RetryButton onRetry={onRetry} disabled={offline} />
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
          <p className="page-lede">Follow every over, score and turning point.</p>
        </div>
        <div className="detail-title-status">
          {stale && <span className="fixture-code"><ShieldCheck size={15} aria-hidden="true" /> Scores may be stale</span>}
          {(status === 'disconnected' || status === 'error') && <RetryButton onRetry={onRetry} disabled={offline} />}
        </div>
      </section>

      {offline && <p className="offline-scorecard-note" role="status">
        {cacheUpdatedAt
          ? `Offline — Last updated at ${formatUpdatedAt(cacheUpdatedAt)}. Network actions are unavailable until you reconnect.`
          : 'Offline — The current scorecard is not saved for offline use on this device.'}
      </p>}
      {error && status !== 'connected' && status !== 'synchronizing' && (
        <p className="connection-warning" role="status">{error.message} {offline
          ? 'The saved scorecard remains available until you reconnect.'
          : 'Current data is retained while the connection retries.'}</p>
      )}
      <Scoreboard match={match} scorecard={scorecard} connectionStatus={status} />

      <div className="match-view-switch" role="group" aria-label="Match detail views">
        <button type="button" aria-pressed={activeView === 'live'} aria-controls="match-panel-live" onClick={() => setActiveView('live')}>Live</button>
        <button type="button" aria-pressed={activeView === 'scorecard'} aria-controls="match-panel-scorecard" onClick={() => setActiveView('scorecard')}>Scorecard</button>
        <button type="button" aria-pressed={activeView === 'commentary'} aria-controls="match-panel-commentary" onClick={() => setActiveView('commentary')}>Commentary</button>
      </div>

      {/* CSS only hides inactive mobile panels so scorecard/feed state and the parent match session stay mounted. */}
      <div className="detail-columns">
        <section className="view-panel live-panel" id="match-panel-live" data-active={activeView === 'live'} aria-label="Live match view">
          <CurrentOver balls={balls} match={match} onViewCommentary={() => setActiveView('commentary')} />
          <PredictionPanel match={match} scorecard={scorecard} balls={balls} syncVersion={syncVersion} leaderboardUpdate={leaderboardUpdate} offline={offline} />
        </section>
        <section className="view-panel scorecard-panel" id="match-panel-scorecard" data-active={activeView === 'scorecard'} aria-label="Scorecard view">
          <Scorecard scorecard={scorecard} />
        </section>
        <section className="view-panel commentary-panel" id="match-panel-commentary" data-active={activeView === 'commentary'} aria-label="Commentary view">
          <DeliveryFeed balls={balls} match={match} inningsSummaries={match.inningsSummaries ?? []} />
          {historyError && <p className="history-warning" role="status">Recent delivery history could not be loaded. Live deliveries will continue to appear. <button type="button" disabled={offline} onClick={onRetryHistory}>Retry history</button></p>}
          {historyLoading && balls.length === 0 && <p className="history-loading" role="status">Loading recent delivery history…</p>}
          <AskMatchPanel key={`${match.id}:${match.currentCycle}`} matchId={match.id} offline={offline} />
          <ChatPanel matchId={match.id} status={status} syncVersion={syncVersion} session={session} offline={offline} />
        </section>
      </div>
    </main>
  )
}

export function MatchDetailPage(props = {}) {
  const { id } = useParams()
  const live = useMatchSync(id)
  return <MatchDetailView key={id} {...live} {...props} />
}
