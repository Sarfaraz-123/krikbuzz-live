const BUCKETS = ['0-5', '6-10', '11+']

function nonNegativeInteger(value, field) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative integer`)
  }
}

export function bucketForRuns(runs) {
  nonNegativeInteger(runs, 'runs')
  if (runs <= 5) return '0-5'
  if (runs <= 10) return '6-10'
  return '11+'
}

export function scorePrediction(pickedBucket, actualRuns) {
  const actualBucket = bucketForRuns(actualRuns)
  const pickedIndex = BUCKETS.indexOf(pickedBucket)
  const actualIndex = BUCKETS.indexOf(actualBucket)
  if (pickedIndex < 0) throw new TypeError('Unknown prediction bucket')
  if (pickedIndex === actualIndex) return 10
  if (Math.abs(pickedIndex - actualIndex) === 1) return 3
  return 0
}

export function applyDelivery(previous, delivery) {
  nonNegativeInteger(previous.runs, 'previous.runs')
  nonNegativeInteger(previous.wickets, 'previous.wickets')
  nonNegativeInteger(previous.legalBalls, 'previous.legalBalls')
  nonNegativeInteger(delivery.batRuns, 'delivery.batRuns')
  nonNegativeInteger(delivery.extras, 'delivery.extras')

  const isLegal = Boolean(delivery.isLegal)
  const isWicket = Boolean(delivery.isWicket)
  const teamRuns = delivery.batRuns + delivery.extras
  const overNumber = Math.floor(previous.legalBalls / 6) + 1
  const ballNumber = (previous.legalBalls % 6) + 1
  const legalBalls = previous.legalBalls + (isLegal ? 1 : 0)
  const wickets = previous.wickets + (isWicket ? 1 : 0)
  const runs = previous.runs + teamRuns
  const overComplete = isLegal && ballNumber === 6
  const completedRuns = delivery.completedRuns ?? delivery.batRuns
  nonNegativeInteger(completedRuns, 'delivery.completedRuns')

  return {
    runs,
    wickets,
    legalBalls,
    teamRuns,
    overNumber,
    ballNumber,
    overComplete,
    runRotation: Boolean(completedRuns % 2),
    // Net state change after the odd-run rotation and end-of-over rotation.
    shouldSwapStrike: Boolean(completedRuns % 2) !== overComplete,
    inningsComplete:
      legalBalls >= 120 ||
      wickets >= 10 ||
      (previous.target != null && runs >= previous.target),
  }
}
