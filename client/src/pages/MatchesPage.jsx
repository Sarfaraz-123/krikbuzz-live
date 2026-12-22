import { ArrowDownRight, CircleHelp, RotateCw } from 'lucide-react'
import { Link } from 'react-router-dom'
import { MatchCard } from '../components/MatchCard.jsx'
import { MessagePanel } from '../components/StatusIndicator.jsx'
import { useMatches } from '../lib/useMatches.js'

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
          <p className="eyebrow">THE MATCH CENTRE <span>·</span> LIVE CRICKET</p>
          <h1>Follow every ball.</h1>
          <p className="page-lede">Scores, scorecards and the moments that shape the match.</p>
        </div>
        <div className="intro-side-note"><span className="intro-number">LIVE</span><span>SEQUENCE<br />SYNCHRONIZED</span></div>
      </div>

      <section className="matches-section" aria-labelledby="matches-heading">
        <div className="section-heading list-section-heading">
          <div>
            <p className="eyebrow">ON THE FIELD</p>
            <h2 id="matches-heading">Matches</h2>
          </div>
          <span className="fixture-note">Persisted match data · refreshes every 30 seconds</span>
        </div>
        {state === 'loading' && <MessagePanel kind="loading" />}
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

      {state === 'ready' && matches.length > 0 && (
        <section className="preview-note" aria-label="Live match data">
          <div className="preview-note-icon"><CircleHelp size={19} aria-hidden="true" /></div>
          <div>
            <strong>Live match data</strong>
            <p>Match cards come from the backend. Open a match for its persisted scorecard and sequence-recovered delivery stream.</p>
          </div>
          <Link to={`/matches/${encodeURIComponent(matches[0].id)}`} className="text-link">Open match <ArrowDownRight size={15} aria-hidden="true" /></Link>
        </section>
      )}
    </main>
  )
}
