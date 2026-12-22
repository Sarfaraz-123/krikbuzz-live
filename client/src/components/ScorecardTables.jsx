function TableScroll({ label, children }) {
  return <div className="table-scroll" role="region" aria-label={label} tabIndex="0">{children}</div>
}

export function BattingTable({ innings }) {
  return (
    <TableScroll label={`${innings.battingTeam.name} batting scorecard`}>
      <table className="score-table batting-table">
        <caption>{innings.battingTeam.name} batting</caption>
        <thead>
          <tr><th scope="col">Batter</th><th scope="col">R</th><th scope="col">B</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col">SR</th><th scope="col">Dismissals</th></tr>
        </thead>
        <tbody>
          {innings.batting.map((row) => (
            <tr key={row.player.id}>
              <th scope="row">{row.player.name}{row.ballsFaced === 0 && row.runs === 0 && row.dismissals === 0 && <small className="row-note">No balls faced</small>}</th>
              <td className="numeric-cell strong-cell">{row.runs}</td>
              <td className="numeric-cell">{row.ballsFaced}</td>
              <td className="numeric-cell">{row.fours}</td>
              <td className="numeric-cell">{row.sixes}</td>
              <td className="numeric-cell">{row.strikeRate.toFixed(2)}</td>
              <td className="numeric-cell">{row.dismissals > 0 ? row.dismissals : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  )
}

export function BowlingTable({ innings }) {
  return (
    <TableScroll label={`${innings.bowlingTeam.name} bowling scorecard`}>
      <table className="score-table bowling-table">
        <caption>{innings.bowlingTeam.name} bowling</caption>
        <thead>
          <tr><th scope="col">Bowler</th><th scope="col">Overs</th><th scope="col">R</th><th scope="col">W</th><th scope="col">Economy</th></tr>
        </thead>
        <tbody>
          {innings.bowling.map((row) => (
            <tr key={row.player.id}>
              <th scope="row">{row.player.name}</th>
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
  return (
    <section className="panel scorecard-section" aria-labelledby="scorecard-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">THE NUMBERS</p>
          <h2 id="scorecard-heading">Scorecard</h2>
        </div>
        <span className="section-count">{scorecard.innings.length} innings <span>·</span> cycle {scorecard.cycle}</span>
      </div>
      <div className="innings-scorecards">
        {scorecard.innings.map((innings) => (
          <section className="innings-scorecard" key={innings.id} aria-labelledby={`innings-heading-${innings.id}`}>
            <div className="innings-scorecard-heading">
              <div>
                <h3 id={`innings-heading-${innings.id}`}>Innings {innings.number} <span>·</span> {innings.battingTeam.name}</h3>
                <p>{innings.runs}/{innings.wickets} <span>·</span> {innings.overs} overs</p>
              </div>
              {innings.result && <span className="innings-result">{innings.result}</span>}
            </div>
            <BattingTable innings={innings} />
            <BowlingTable innings={innings} />
          </section>
        ))}
      </div>
      <p className="scorecard-note">Dismissal types and a definitive did-not-bat flag are not included in the current API response.</p>
    </section>
  )
}

