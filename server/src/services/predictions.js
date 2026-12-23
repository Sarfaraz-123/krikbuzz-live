import { scorePrediction } from '../simulator/scoring.js'

const bucketNames = ['zero_to_five', 'six_to_ten', 'eleven_plus']
const bucketLabels = ['0-5', '6-10', '11+']

export async function settleOverPredictions(tx, { inningsId, overNumber, inningsComplete = false }) {
  const aggregate = await tx.ball.aggregate({
    where: { inningsId, overNumber },
    _sum: { batRuns: true, extras: true },
  })
  const actualRuns = (aggregate._sum.batRuns ?? 0) + (aggregate._sum.extras ?? 0)
  const points = bucketLabels.map((bucket) => scorePrediction(bucket, actualRuns))
  const settledAt = new Date()

  // The unique prediction row is settled once. The predicate makes retries
  // idempotent even if a caller reaches this after an uncertain commit result.
  await tx.$queryRaw`
    UPDATE "Prediction"
    SET "points" = CASE "bucket"::text
          WHEN '0-5' THEN ${points[0]}
          WHEN '6-10' THEN ${points[1]}
          WHEN '11+' THEN ${points[2]}
        END,
        "settledAt" = ${settledAt}
    WHERE "inningsId" = ${inningsId}
      AND "overNumber" = ${overNumber}
      AND "settledAt" IS NULL
    RETURNING "id"
  `

  // An innings can end before the next over starts. Close any predictions for
  // that unplayed over at zero so no row remains pending forever.
  if (inningsComplete) {
    await tx.prediction.updateMany({
      where: { inningsId, settledAt: null },
      data: { points: 0, settledAt },
    })
  }
}

export function predictionBucketName(label) {
  const index = bucketLabels.indexOf(label)
  return index < 0 ? null : bucketNames[index]
}
