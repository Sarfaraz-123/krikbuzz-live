import { ArrowDownRight, CircleHelp } from 'lucide-react'
import { Link } from 'react-router-dom'
import { MatchCard } from '../components/MatchCard.jsx'
import { MessagePanel } from '../components/StatusIndicator.jsx'

export function MatchesPage({ matches, state = 'ready' }) {
  return (
    <main className="page-shell matches-page" id="main-content">
      <div className="page-intro">
        <div>
          <p className="eyebrow">THE MATCH CENTRE <span>·</span> FIXTURE PREVIEW</p>
          <h1>Follow every ball.</h1>
          <p className="page-lede">Scores, scorecards and the moments that shape the match.</p>
        </div>
        <div className="intro-side-note"><span className="intro-number">02</span><span>PHASE<br />2.4 PREVIEW</span></div>
      </div>

      <section className="matches-section" aria-labelledby="matches-heading">
        <div className="section-heading list-section-heading">
          <div>
            <p className="eyebrow">ON THE FIELD</p>
            <h2 id="matches-heading">Matches</h2>
          </div>
          <span className="fixture-note">Fixture data · backend connection not active</span>
        </div>
        {state === 'loading' && <MessagePanel kind="loading" />}
        {state === 'error' && <MessagePanel kind="error">Match fixture data could not be shown.</MessagePanel>}
        {state === 'ready' && matches.length === 0 && <MessagePanel kind="empty">There are no fixture matches to display yet.</MessagePanel>}
        {state === 'ready' && matches.length > 0 && (
          <div className="match-grid">
            {matches.map((match) => <MatchCard key={match.id} match={match} />)}
          </div>
        )}
      </section>

      <section className="preview-note" aria-label="Preview details">
        <div className="preview-note-icon"><CircleHelp size={19} aria-hidden="true" /></div>
        <div>
          <strong>Preview mode</strong>
          <p>This page uses contract-shaped fixture data. Match results and connection status are not coming from the backend.</p>
        </div>
        <Link to="/matches/demo" className="text-link">Open match <ArrowDownRight size={15} aria-hidden="true" /></Link>
      </section>
    </main>
  )
}

