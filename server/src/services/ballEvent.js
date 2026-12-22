export function serializeBallEvent(ball, inningsNumber = ball.innings?.number) {
  if (!Number.isInteger(inningsNumber)) throw new TypeError('Ball event requires an innings number')

  return {
    type: 'ball',
    matchId: ball.matchId,
    seq: ball.seq,
    cycle: ball.cycle,
    innings: inningsNumber,
    over: ball.overNumber,
    ball: ball.ballNumber,
    batsman: { id: ball.striker.id, name: ball.striker.name },
    nonStriker: { id: ball.nonStriker.id, name: ball.nonStriker.name },
    bowler: { id: ball.bowler.id, name: ball.bowler.name },
    batRuns: ball.batRuns,
    extras: ball.extras,
    extraType: ball.extraType,
    runs: ball.batRuns + ball.extras,
    isLegal: ball.isLegal,
    isWicket: ball.isWicket,
    totalRuns: ball.inningsRuns,
    totalWickets: ball.inningsWickets,
    legalBalls: ball.legalBalls,
    committedAt: ball.createdAt.toISOString(),
  }
}
