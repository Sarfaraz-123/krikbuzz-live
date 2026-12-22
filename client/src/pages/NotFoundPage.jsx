import { Link } from 'react-router-dom'
import { MessagePanel } from '../components/StatusIndicator.jsx'

export function NotFoundPage() {
  return (
    <main className="page-shell detail-page" id="main-content">
      <MessagePanel
        kind="error"
        title="Page not found"
        action={<Link className="back-link" to="/matches">Return to matches</Link>}
      >
        This page is outside the current match-centre preview.
      </MessagePanel>
    </main>
  )
}
