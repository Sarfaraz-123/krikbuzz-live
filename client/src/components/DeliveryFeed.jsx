import { useState } from 'react'
import { ArrowRight, Sparkles, Trophy } from 'lucide-react'
import { describeDelivery, formatDeliveryNotation } from '../lib/cricket.js'
import { PreviousResult } from './PreviousResult.jsx'
import { DeliveryIndicator } from './DeliveryIndicator.jsx'

const INITIAL_DELIVERIES = 15
const DELIVERY_PAGE_SIZE = 15

function currentCycleSummary(match) {
  if (!match) return null
  return { cycle: match.currentCycle, status: match.status, result: match.scoreboard?.result, innings: match.innings ?? [] }
}

function timelineItems(newestFirst, match, inningsSummaries = []) {
  const byCycle = new Map((match?.recentCycleSummaries ?? []).map((summary) => [summary.cycle, summary]))
  const current = currentCycleSummary(match)
  if (current) byCycle.set(current.cycle, current)

  const eventCycles = new Set(newestFirst.map((event) => event.cycle))
  const aiCycles = new Set(inningsSummaries.map((summary) => summary.cycle))
  const currentCycle = match?.currentCycle
  const cycles = new Set(eventCycles)
  if (Number.isSafeInteger(currentCycle)) cycles.add(currentCycle)
  for (const cycle of byCycle.keys()) {
    if (eventCycles.has(cycle) || cycle === currentCycle - 1) cycles.add(cycle)
  }
  for (const cycle of aiCycles) cycles.add(cycle)

  const orderedCycles = [...cycles].sort((left, right) => right - left)
  const items = []
  for (let index = 0; index < orderedCycles.length; index += 1) {
    const cycle = orderedCycles[index]
    const summary = byCycle.get(cycle)
    const cycleEvents = newestFirst.filter((event) => event.cycle === cycle)
    const first = summary?.innings?.find((innings) => innings.number === 1)
    const second = summary?.innings?.find((innings) => innings.number === 2)

    if (summary?.status === 'completed' && summary.result) {
      items.push({ kind: 'completion', cycle, result: summary.result, innings: summary.innings })
    }

    for (const number of [2, 1]) {
      const deliveries = cycleEvents.filter((event) => event.innings === number)
      const inningsSummary = inningsSummaries.find((item) => item.cycle === cycle && item.innings === number)
      if (inningsSummary) items.push({ kind: 'innings-summary', summary: inningsSummary })
      if (deliveries.length > 0) {
        items.push({ kind: 'innings-label', cycle, innings: number, key: `innings:${cycle}:${number}` })
        items.push(...deliveries.map((event) => ({ kind: 'delivery', event })))
      }
      if (number === 2 && first?.status === 'completed' && second) {
        items.push({ kind: 'innings-transition', cycle, first, second })
      }
    }

    const olderCycle = orderedCycles[index + 1]
    if (olderCycle != null && cycle === currentCycle && match.status !== 'completed' && first) {
      items.push({ kind: 'cycle-start', cycle, first })
    }
  }
  return items
}

function InningsSummaryCard({ summary }) {
  return (
    <li className="lifecycle-item lifecycle-innings-summary" aria-label={`Cycle ${summary.cycle}, innings ${summary.innings} summary`}>
      <Sparkles size={17} aria-hidden="true" />
      <div className="lifecycle-body">
        <p className="lifecycle-kicker">Cycle {summary.cycle} <span>·</span> Innings {summary.innings} <span>·</span> {summary.source === 'ai' ? 'AI innings summary' : 'Data-based fallback'}</p>
        <ul className="innings-summary-highlights">
          {summary.highlights.map((highlight, index) => <li key={`${summary.cycle}:${summary.innings}:${index}`}>{highlight}</li>)}
        </ul>
      </div>
    </li>
  )
}

function visibleTimeline(items, visibleDeliveries, totalDeliveries) {
  if (visibleDeliveries >= totalDeliveries) return items
  let count = 0
  const end = items.findIndex((item) => {
    if (item.kind !== 'delivery') return false
    count += 1
    return count === visibleDeliveries
  })
  return end < 0 ? items : items.slice(0, end + 1)
}

function CompletionSummary({ item, teams }) {
  return (
    <li className="lifecycle-item lifecycle-completion" aria-label={`Cycle ${item.cycle} match completed: ${item.result}`}>
      <Trophy size={20} aria-hidden="true" />
      <div className="lifecycle-body">
        <p className="lifecycle-kicker">Cycle {item.cycle} <span>·</span> Match completed</p>
        <strong className="lifecycle-result">{item.result}</strong>
        <div className="lifecycle-scores">
          {teams.map((team) => {
            const innings = item.innings?.find((candidate) => candidate.battingTeam.id === team.id)
            return innings ? <span key={team.id}><b>{team.code}</b> {innings.runs}/{innings.wickets} <small>· {innings.overs} ov</small></span> : null
          })}
        </div>
      </div>
    </li>
  )
}

function InningsTransition({ item }) {
  return (
    <li className="lifecycle-item lifecycle-innings" aria-label={`Innings one completed. Target ${item.second.target}. Innings two started.`}>
      <ArrowRight size={17} aria-hidden="true" />
      <div className="lifecycle-body">
        <p className="lifecycle-kicker">Innings 1 complete <span>·</span> Innings 2 started</p>
        <strong>{item.first.battingTeam.name} {item.first.runs}/{item.first.wickets}</strong>
        <span className="lifecycle-detail">{item.first.overs} overs <span>·</span> Target {item.second.target} <span>·</span> {item.second.battingTeam.name} to chase</span>
      </div>
    </li>
  )
}

function currentOverEvents(balls, match) {
  const chronological = [...balls].sort((left, right) => left.seq - right.seq)
  const active = match
    ? chronological.filter((event) => event.cycle === match.currentCycle && event.innings === match.scoreboard?.number)
    : chronological
  const latest = active.at(-1)
  if (!latest) return { latest: null, events: [] }
  return {
    latest,
    events: active.filter((event) => event.cycle === latest.cycle && event.innings === latest.innings && event.over === latest.over),
    recent: active.slice(-3).reverse(),
  }
}

export function CurrentOver({ balls, match = null, onViewCommentary }) {
  const { latest, events, recent = [] } = currentOverEvents(balls, match)
  return (
    <section className="panel current-over-panel" aria-labelledby="current-over-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">LIVE OVER</p>
          <h2 id="current-over-heading">Current over {latest?.over ?? '—'}</h2>
        </div>
        {latest && <span className="section-count">Cycle {latest.cycle} <span>·</span> Innings {latest.innings}</span>}
      </div>
      {events.length > 0 ? (
        <>
          <div className="over-summary-row">
            <div className="current-over-balls" aria-label={`Deliveries in over ${latest.over}`}>
              {events.map((event) => <DeliveryIndicator key={`${event.matchId}-${event.seq}`} event={event} compact />)}
            </div>
            <p className="over-runs">Over runs <strong>{events.reduce((total, event) => total + event.runs, 0)}</strong></p>
          </div>
          <div className="latest-deliveries">
            <h3>Latest deliveries</h3>
            <ol aria-label="Latest three deliveries">
              {recent.map((event) => (
                <li key={`${event.matchId}-${event.seq}`}>
                  <span className="latest-delivery-notation">{formatDeliveryNotation(event)}</span>
                  <DeliveryIndicator event={event} compact />
                  <span className="latest-delivery-copy"><strong>{describeDelivery(event)}</strong><small>{event.batsman.name} <span>·</span> {event.bowler.name}</small></span>
                  <strong className="latest-delivery-score">{event.totalRuns}/{event.totalWickets}</strong>
                </li>
              ))}
            </ol>
          </div>
          {onViewCommentary && <button className="view-commentary-button" type="button" onClick={onViewCommentary}>View full commentary</button>}
        </>
      ) : <p className="current-over-empty">Waiting for the first delivery.</p>}
    </section>
  )
}

export function DeliveryFeed({ balls, match = null, inningsSummaries = match?.inningsSummaries ?? [] }) {
  const [visibleDeliveries, setVisibleDeliveries] = useState(INITIAL_DELIVERIES)
  const chronological = balls.slice(-50).sort((left, right) => left.seq - right.seq)
  const newestFirst = [...chronological].reverse()
  const items = timelineItems(newestFirst, match, inningsSummaries)
  const deliveryCount = items.reduce((count, item) => count + Number(item.kind === 'delivery'), 0)
  const shownItems = visibleTimeline(items, visibleDeliveries, deliveryCount)
  const shownCount = Math.min(visibleDeliveries, deliveryCount)
  const teams = match ? [match.teamA, match.teamB] : []

  return (
    <section className="panel delivery-feed" aria-labelledby="delivery-heading">
      <div className="section-heading feed-heading">
        <div>
          <p className="eyebrow">THE ACTION</p>
          <h2 id="delivery-heading">Ball-by-ball</h2>
        </div>
        <span className="section-count">Newest first</span>
      </div>
      <PreviousResult match={match} />
      {items.length === 0 ? (
        <p className="delivery-empty">No deliveries have been recorded for this match yet.</p>
      ) : (
        <ol className="delivery-list" aria-label="Recent match events, newest first">
          {shownItems.map((item) => {
            if (item.kind === 'completion') return <CompletionSummary key={`completion:${item.cycle}`} item={item} teams={teams} />
            if (item.kind === 'innings-transition') return <InningsTransition key={`innings-transition:${item.cycle}`} item={item} />
            if (item.kind === 'innings-summary') return <InningsSummaryCard key={`innings-summary:${item.summary.cycle}:${item.summary.innings}`} summary={item.summary} />
            if (item.kind === 'cycle-start') {
              return <li className="lifecycle-separator" key={`cycle-start:${item.cycle}`}>New match started <span>·</span> Cycle {item.cycle} <span>·</span> {item.first.battingTeam.name} to bat</li>
            }
            if (item.kind === 'innings-label') {
              return <li className="delivery-separator" key={item.key}>Cycle {item.cycle} <span>·</span> Innings {item.innings}</li>
            }

            const event = item.event
            return (
              <li className="delivery-item" data-seq={event.seq} key={`${event.matchId}-${event.seq}`}>
                <span className="delivery-over">{formatDeliveryNotation(event)}</span>
                <DeliveryIndicator event={event} />
                <div className="delivery-copy">
                  <strong>{event.commentary || describeDelivery(event)}</strong>
                  {event.commentarySource && <span className={`commentary-attribution commentary-attribution-${event.commentarySource}`}>
                    {event.commentarySource === 'ai' ? 'AI commentary' : 'Data-based fallback'}
                  </span>}
                  {!event.commentarySource && event.commentaryPending && <span className="commentary-pending">Commentary pending…</span>}
                  <p>{event.batsman.name} <span>·</span> {event.bowler.name}</p>
                </div>
                <span className="delivery-score" aria-label={`Score ${event.totalRuns} for ${event.totalWickets}`}>{event.totalRuns}/{event.totalWickets}</span>
              </li>
            )
          })}
        </ol>
      )}
      {shownCount < deliveryCount && (
        <button className="load-more-button" type="button" onClick={() => setVisibleDeliveries((count) => Math.min(count + DELIVERY_PAGE_SIZE, deliveryCount))}>Load more deliveries</button>
      )}
    </section>
  )
}
