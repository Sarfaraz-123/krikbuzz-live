export function createInningsState({
  cycle,
  inningsNumber,
  inningsId,
  battingTeamId,
  bowlingTeamId,
  target = null,
  battingPlayers,
  bowlingPlayers,
}) {
  const batters = [...battingPlayers].sort((a, b) => a.battingOrder - b.battingOrder)
  const bowlers = [...bowlingPlayers]
    .filter((player) => player.isBowler)
    .sort((a, b) => a.battingOrder - b.battingOrder)

  if (batters.length < 2) throw new Error('Each team needs at least two batters')
  if (bowlers.length === 0) throw new Error('Each team needs at least one bowler')

  return {
    cycle,
    inningsNumber,
    inningsId,
    battingTeamId,
    bowlingTeamId,
    target,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    strikerId: batters[0].id,
    nonStrikerId: batters[1].id,
    bowlerId: bowlers[0].id,
    batterIds: batters.map((player) => player.id),
    bowlerIds: bowlers.map((player) => player.id),
    nextBatterIndex: 2,
    bowlerIndex: 0,
  }
}
