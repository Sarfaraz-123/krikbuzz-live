export const SIMULATOR_INNINGS_LEGAL_BALL_LIMIT = 120

export function formatOvers(legalBalls) {
  if (!Number.isInteger(legalBalls) || legalBalls < 0) return '—'
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`
}

export function formatDeliveryNotation(event) {
  if (!Number.isSafeInteger(event?.over) || event.over < 1 || !Number.isSafeInteger(event?.ball) || event.ball < 1 || event.ball > 6) return '—'
  return `${event.over - 1}.${event.ball}`
}

export function chaseSummary(innings, legalBallLimit = SIMULATOR_INNINGS_LEGAL_BALL_LIMIT) {
  if (!innings || innings.status !== 'live' || !Number.isInteger(innings.target)) return null
  const runsRequired = Math.max(0, innings.target - innings.runs)
  const legalBallsRemaining = Math.max(0, legalBallLimit - innings.legalBalls)
  const requiredRunRate = legalBallsRemaining > 0
    ? Number(((runsRequired * 6) / legalBallsRemaining).toFixed(2))
    : null

  return { runsRequired, legalBallsRemaining, requiredRunRate }
}

export function describeDelivery(event) {
  const runSuffix = event.runs === 1 ? 'run' : 'runs'
  if (event.isWicket) return `Wicket${event.runs ? ` · ${event.runs} ${runSuffix}` : ''}`
  if (event.extraType === 'wide') return `Wide${event.extras ? ` · ${event.extras} ${runSuffix}` : ''}`
  if (event.extraType === 'no_ball') {
    const batRunText = event.batRuns ? ` + ${event.batRuns} bat ${event.batRuns === 1 ? 'run' : 'runs'}` : ''
    return `No ball · ${event.extras} extra${batRunText}`
  }
  if (event.batRuns === 6) return 'Six'
  if (event.batRuns === 4) return 'Four'
  if (event.runs === 0) return 'Dot ball'
  return `${event.runs} ${runSuffix}`
}

