function classifyDelivery(event) {
  if (event.extraType === 'wide' || event.extraType === 'no_ball') return 'extra'
  if (event.isWicket) return 'wicket'
  if (event.batRuns === 4) return 'four'
  if (event.batRuns === 6) return 'six'
  return 'neutral'
}

function indicatorText(event) {
  if (event.extraType === 'wide') return 'Wd'
  if (event.extraType === 'no_ball') return 'Nb'
  if (event.isWicket) return 'W'
  return String(event.batRuns)
}

function accessibleLabel(event) {
  const outcome = event.extraType === 'wide'
    ? 'Wide'
    : event.extraType === 'no_ball'
      ? 'No ball'
      : event.isWicket
        ? 'Wicket'
        : `${event.batRuns} ${event.batRuns === 1 ? 'run' : 'runs'}`
  const runs = event.extraType
    ? `, ${event.runs} total ${event.runs === 1 ? 'run' : 'runs'}`
    : event.isWicket && event.runs > 0
      ? `, ${event.runs} ${event.runs === 1 ? 'run' : 'runs'}`
      : ''
  return `${outcome}${runs}${event.isWicket && event.extraType ? ', wicket' : ''}`
}

export function DeliveryIndicator({ event, compact = false }) {
  const showRuns = (event.extraType || event.isWicket) && event.runs > 0
  return (
    <span role="img" className={`delivery-indicator delivery-indicator-${classifyDelivery(event)}${compact ? ' delivery-indicator-compact' : ''}`} aria-label={accessibleLabel(event)} title={accessibleLabel(event)}>
      <span className="delivery-indicator-main">{indicatorText(event)}</span>
      {showRuns && <small className="delivery-indicator-runs">+{event.runs}</small>}
      {event.isWicket && event.extraType && <small className="delivery-indicator-wicket-badge">W</small>}
    </span>
  )
}
