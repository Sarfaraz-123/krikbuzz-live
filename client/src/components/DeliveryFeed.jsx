import { describeDelivery, formatDeliveryNotation } from '../lib/cricket.js'
import { Fragment } from 'react'

export function DeliveryFeed({ balls }) {
  const chronological = balls.slice(-50).sort((a, b) => a.seq - b.seq)
  const newestFirst = [...chronological].reverse()
  const latest = chronological.at(-1)
  const currentOver = latest
    ? chronological.filter((event) => event.cycle === latest.cycle && event.innings === latest.innings && event.over === latest.over)
    : []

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
        <p className="delivery-empty">No deliveries have been recorded for this match yet.</p>
      ) : (
        <>
          <div className="current-over" aria-label={`Current over ${latest.over}`}>
            <span>Current over <strong>{latest.over}</strong></span>
            <div className="current-over-balls">
              {currentOver.map((event) => <span key={`${event.matchId}-${event.seq}`} className={event.isWicket ? 'current-over-wicket' : ''}>{event.extraType === 'wide' ? 'Wd' : event.extraType === 'no_ball' ? 'Nb' : event.runs}{event.isWicket ? ' W' : ''}</span>)}
            </div>
          </div>
          <ol className="delivery-list" aria-live="polite">
            {newestFirst.map((event, index) => {
              const newer = newestFirst[index - 1]
              const startsSection = !newer || newer.cycle !== event.cycle || newer.innings !== event.innings
              return (
                <Fragment key={`${event.matchId}-${event.seq}`}>
                  {startsSection && (
                    <li className="delivery-separator" aria-label={`Cycle ${event.cycle}, innings ${event.innings}`}>
                      Cycle {event.cycle} <span>·</span> Innings {event.innings}
                    </li>
                  )}
                  <li className={`delivery-item${event.isWicket ? ' delivery-wicket' : ''}`} data-seq={event.seq}>
                    <span className="delivery-over">{formatDeliveryNotation(event)}</span>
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
                </Fragment>
              )
            })}
          </ol>
        </>
      )}
    </section>
  )
}

