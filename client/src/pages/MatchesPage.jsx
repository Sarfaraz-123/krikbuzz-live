import { RotateCw } from 'lucide-react'
import { MatchCard } from '../components/MatchCard.jsx'
import { MessagePanel } from '../components/StatusIndicator.jsx'
import { useMatches } from '../lib/useMatches.js'

function MatchListSkeleton() {
  return (
    <div className="match-grid match-grid-skeleton" role="status" aria-label="Loading matches">
      {Array.from({ length: 3 }, (_value, index) => <div className="match-card-skeleton" key={index}><span /><span /><span /><span /></div>)}
    </div>
  )
}

export function MatchesPage({ matches: suppliedMatches, state: suppliedState, error: suppliedError, retry: suppliedRetry } = {}) {
  const live = useMatches()
  const matches = suppliedMatches ?? live.matches
  const state = suppliedState ?? live.state
  const error = suppliedError ?? live.error
  const retry = suppliedRetry ?? live.retry

  return (
    <main className="page-shell matches-page" id="main-content">
      <div className="page-intro">
        <div>
          <p className="eyebrow">INDIA AI OPEN 2026 <span>·</span> ROUND 2</p>
          <h1>Live cricket, in full.</h1>
          <p className="page-lede">Follow the score, innings and every delivery as the match moves.</p>
        </div>
      </div>

      <section className="matches-section" aria-labelledby="matches-heading">
        <div className="section-heading list-section-heading">
          <div>
            <p className="eyebrow">MATCH CENTRE</p>
            <h2 id="matches-heading">Matches</h2>
          </div>
          <span className="fixture-note">Scores refresh every 30 seconds</span>
        </div>
        {state === 'loading' && <MatchListSkeleton />}
        {state === 'error' && (
          <MessagePanel kind="error" title="Could not load matches">
            {error?.message ?? 'The match service is unavailable.'}
            <button className="inline-retry" type="button" onClick={retry}><RotateCw size={14} aria-hidden="true" /> Retry</button>
          </MessagePanel>
        )}
        {state === 'ready' && matches.length === 0 && <MessagePanel kind="empty">There are no persisted matches to display yet.</MessagePanel>}
        {state === 'ready' && matches.length > 0 && (
          <>
            {error && <p className="stale-list-note" role="status">Refresh failed. Showing the last successful match list. <button type="button" onClick={retry}>Retry</button></p>}
            <div className="match-grid">
              {matches.map((match) => <MatchCard key={match.id} match={match} />)}
            </div>
          </>
        )}
      </section>

    </main>
  )
}
