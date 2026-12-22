const statusText = {
  fixture: 'Fixture preview',
  loading: 'Loading',
  empty: 'No matches',
  error: 'Could not load',
  connecting: 'Connecting',
  synchronizing: 'Syncing match history',
  connected: 'Connected',
  reconnecting: 'Reconnecting',
  disconnected: 'Disconnected',
  live: 'Live',
  completed: 'Completed',
}

export function StatusIndicator({ status, label, compact = false }) {
  const text = label ?? statusText[status] ?? status
  return (
    <span className={`status status-${status}${compact ? ' status-compact' : ''}`} role="status">
      <span className="status-dot" aria-hidden="true" />
      {text}
    </span>
  )
}

export function MessagePanel({ kind = 'loading', title, children, action }) {
  const fallbackTitles = {
    loading: 'Loading match centre',
    empty: 'No matches to show',
    error: 'Match centre unavailable',
  }
  return (
    <section className={`message-panel message-${kind}`} aria-live={kind === 'loading' ? 'polite' : 'assertive'}>
      {kind === 'loading' && <span className="loading-ring" aria-hidden="true" />}
      <h2>{title ?? fallbackTitles[kind]}</h2>
      {children && <p>{children}</p>}
      {action}
    </section>
  )
}

