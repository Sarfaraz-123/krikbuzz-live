import { useState } from 'react'

function TableScroll({ label, children, className = '' }) {
  return (
    <div className="table-frame">
      <div className={`table-scroll ${className}`} role="region" aria-label={label} tabIndex="0">{children}</div>
      <p className="table-scroll-hint">Swipe sideways to see all statistics.</p>
    </div>
  )
}

function deriveTotalExtras(innings) {
  const batterRuns = innings.batting.reduce((total, row) => total + row.runs, 0)
  const extras = innings.runs - batterRuns
  return Number.isSafeInteger(extras) && extras >= 0 ? extras : null
}

export function BattingTable({ innings }) {
  const extras = deriveTotalExtras(innings)
  return (
    <TableScroll label={`${innings.battingTeam.name} batting scorecard`}>
      <table className="score-table batting-table">
        <caption>{innings.battingTeam.name} batting</caption>
        <colgroup>
          <col className="batting-player-column" />
          <col className="batting-stat-column" />
          <col className="batting-stat-column" />
          <col className="batting-stat-column" />
          <col className="batting-stat-column" />
          <col className="batting-rate-column" />
        </colgroup>
        <thead>
          <tr><th className="sticky-player-cell" scope="col">Batter</th><th className="numeric-heading" scope="col">R</th><th className="numeric-heading" scope="col">B</th><th className="numeric-heading" scope="col">4s</th><th className="numeric-heading" scope="col">6s</th><th className="numeric-heading" scope="col">SR</th></tr>
        </thead>
        <tbody>
          {innings.batting.map((row) => (
            <tr key={row.player.id}>
              <th className="sticky-player-cell" scope="row">
                {row.player.name}
                {row.dismissals > 0 && <small className="batting-status batting-status-out">Out</small>}
                {row.dismissals === 0 && row.ballsFaced > 0 && <small className="batting-status">Not out</small>}
              </th>
              <td className="numeric-cell strong-cell">{row.runs}</td>
              <td className="numeric-cell">{row.ballsFaced}</td>
              <td className="numeric-cell">{row.fours}</td>
              <td className="numeric-cell">{row.sixes}</td>
              <td className="numeric-cell">{row.strikeRate.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          {extras !== null && <tr className="scorecard-extras-row"><th scope="row">Extras</th><td colSpan="5" className="batting-total-value">{extras}</td></tr>}
          <tr>
            <th scope="row">Total</th>
            <td colSpan="5" className="batting-total-value">{innings.runs}/{innings.wickets} <span>({innings.overs} overs, RR: {innings.runRate.toFixed(2)})</span></td>
          </tr>
        </tfoot>
      </table>
    </TableScroll>
  )
}

export function BowlingTable({ innings }) {
  return (
    <TableScroll label={`${innings.bowlingTeam.name} bowling scorecard`} className="bowling-scroll">
      <table className="score-table bowling-table">
        <caption>{innings.bowlingTeam.name} bowling</caption>
        <colgroup>
          <col className="bowling-player-column" />
          <col className="bowling-overs-column" />
          <col className="bowling-stat-column" />
          <col className="bowling-stat-column" />
          <col className="bowling-economy-column" />
        </colgroup>
        <thead><tr><th className="sticky-player-cell" scope="col">Bowler</th><th className="numeric-heading" scope="col">O</th><th className="numeric-heading" scope="col">R</th><th className="numeric-heading" scope="col">W</th><th className="numeric-heading" scope="col">ECO</th></tr></thead>
        <tbody>
          {innings.bowling.map((row) => (
            <tr key={row.player.id}>
              <th className="sticky-player-cell" scope="row">
                {row.player.name}
              </th>
              <td className="numeric-cell">{row.overs}</td>
              <td className="numeric-cell">{row.runsConceded}</td>
              <td className="numeric-cell strong-cell">{row.wickets}</td>
              <td className="numeric-cell">{row.economy.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  )
}

export function Scorecard({ scorecard }) {
  const innings = scorecard.innings ?? []
  const inningIds = innings.map((item) => item.id).join(':')
  const selectionKey = `${scorecard.matchId ?? ''}:${scorecard.cycle}:${inningIds}`
  const [selection, setSelection] = useState(() => ({ key: selectionKey, id: innings.at(-1)?.id ?? null }))
  const selectedId = selection.key === selectionKey ? selection.id : innings.at(-1)?.id ?? null

  const selected = innings.find((item) => item.id === selectedId) ?? innings.at(-1)

  return (
    <section className="panel scorecard-section" aria-labelledby="scorecard-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">THE NUMBERS</p>
          <h2 id="scorecard-heading">Scorecard</h2>
        </div>
        <span className="section-count">{innings.length} {innings.length === 1 ? 'inning' : 'innings'} <span>·</span> cycle {scorecard.cycle}</span>
      </div>
      {innings.length > 1 && (
        <div className="innings-picker" role="group" aria-label="Choose scorecard innings">
          {innings.map((item) => (
            <button key={item.id} type="button" aria-pressed={selected?.id === item.id} onClick={() => setSelection({ key: selectionKey, id: item.id })}>
              <span>{item.number === 1 ? '1st' : '2nd'} innings</span>
              <strong>{item.battingTeam.code} {item.runs}/{item.wickets}</strong>
            </button>
          ))}
        </div>
      )}
      {selected ? (
        <section className="innings-scorecard" aria-labelledby={`innings-heading-${selected.id}`}>
          <div className={`innings-scorecard-heading${selected.status === 'live' ? ' innings-scorecard-active' : ''}`}>
            <div>
              <h3 id={`innings-heading-${selected.id}`}>{selected.number === 1 ? '1st' : '2nd'} innings <span>·</span> {selected.battingTeam.name}</h3>
              <p>{selected.runs}/{selected.wickets} <span>·</span> {selected.overs} overs</p>
            </div>
            {selected.status === 'live' && <span className="innings-active-label">Current innings</span>}
            {selected.result && <span className="innings-result">{selected.result}</span>}
          </div>
          <BattingTable innings={selected} />
          {selected.bowling.length > 0 ? <BowlingTable innings={selected} /> : <p className="scorecard-empty">No bowling figures are available yet.</p>}
        </section>
      ) : <p className="scorecard-empty">No innings have been recorded yet.</p>}
    </section>
  )
}
