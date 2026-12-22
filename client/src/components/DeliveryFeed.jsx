import { describeDelivery } from '../lib/cricket.js'

export function DeliveryFeed({ balls }) {
  const newestFirst = balls.slice(-50).sort((a, b) => b.seq - a.seq)

  return (
    <section className="panel delivery-feed" aria-labelledby="delivery-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">THE ACTION</p>
          <h2 id="delivery-heading">Ball-by-ball</h2>
        </div>
        <span className="section-count">Recent deliveries <span>·</span> newest first</span>
      </div>
      {newestFirst.length === 0 ? (
        <p className="delivery-empty">No delivery history in this fixture.</p>
      ) : (
        <ol className="delivery-list" aria-live="polite">
          {newestFirst.map((event) => (
            <li className={`delivery-item${event.isWicket ? ' delivery-wicket' : ''}`} data-seq={event.seq} key={`${event.matchId}-${event.seq}`}>
              <span className="delivery-over">{event.over}.{event.ball}</span>
              <span className="delivery-marker" aria-hidden="true" />
              <div className="delivery-copy">
                <div className="delivery-title-row">
                  <strong>{describeDelivery(event)}</strong>
                  <span className="delivery-score">{event.totalRuns}/{event.totalWickets}</span>
                </div>
                <p>{event.batsman.name} <span>off</span> {event.bowler.name}</p>
                {(event.extraType || event.isWicket) && (
                  <span className={`delivery-tag${event.isWicket ? ' delivery-tag-wicket' : ''}`}>
                    {event.isWicket ? 'WICKET' : event.extraType === 'wide' ? 'WIDE' : 'NO BALL'}
                  </span>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

