import { bucketForRuns, scorePrediction } from '../simulator/scoring.js'

const bucketNames = ['zero_to_five', 'six_to_ten', 'eleven_plus']
const bucketLabels = ['0-5', '6-10', '11+']

export async function settleOverPredictions(tx, { matchId, inningsId, cycle, innings, overNumber, inningsComplete = false }) {
  const aggregate = await tx.ball.aggregate({
    where: { inningsId, overNumber },
    _sum: { batRuns: true, extras: true },
  })
  const actualRuns = (aggregate._sum.batRuns ?? 0) + (aggregate._sum.extras ?? 0)
  const points = bucketLabels.map((bucket) => scorePrediction(bucket, actualRuns))
  const settledAt = new Date()

  // The unique prediction row is settled once. The predicate makes retries
  // idempotent even if a caller reaches this after an uncertain commit result.
  const settledRows = await tx.$queryRaw`
    UPDATE "Prediction"
    SET "points" = CASE "bucket"::text
          WHEN '0-5' THEN ${points[0]}::integer
          WHEN '6-10' THEN ${points[1]}::integer
          WHEN '11+' THEN ${points[2]}::integer
        END,
        "settledAt" = ${settledAt}
    WHERE "inningsId" = ${inningsId}
      AND "overNumber" = ${overNumber}
      AND "settledAt" IS NULL
    RETURNING "id", "userId", "points"
  `

  // An innings can end before the next over starts. Close any predictions for
  // that unplayed over at zero so no row remains pending forever.
  let closedUnplayedCount = 0
  if (inningsComplete) {
    const closed = await tx.prediction.updateMany({
      where: { inningsId, settledAt: null },
      data: { points: 0, settledAt },
    })
    closedUnplayedCount = closed.count
  }

  const settledCount = settledRows.length + closedUnplayedCount
  if (!settledCount || !matchId) return { settledCount, leaderboard: null }

  return {
    settledCount,
    leaderboard: {
      type: 'leaderboard_update',
      matchId,
      cycle,
      innings,
      over: overNumber,
      leaderboard: (await readLeaderboardRows(tx, matchId))?.leaderboard ?? [],
    },
  }
}

export function predictionBucketName(label) {
  const index = bucketLabels.indexOf(label)
  return index < 0 ? null : bucketNames[index]
}

export function formatPredictionHistory(rows) {
  return rows.filter((row) => row.predictionId !== null).map((row) => {
    const actual = row.settledAt && row.deliveryCount > 0
      ? { runs: row.actualRuns, bucket: bucketForRuns(row.actualRuns) }
      : null
    return {
      id: row.predictionId,
      innings: row.innings,
      cycle: row.cycle,
      over: row.overNumber,
      bucket: row.bucket,
      status: row.settledAt ? 'settled' : 'pending',
      actual,
      points: row.points,
      createdAt: new Date(row.createdAt),
      settledAt: row.settledAt ? new Date(row.settledAt) : null,
    }
  })
}

export async function readLeaderboardRows(tx, matchId) {
  const rows = await tx.$queryRaw`
    WITH totals AS (
      SELECT p."userId", u."name", SUM(p."points")::int AS "points",
             COUNT(*)::int AS "predictionCount",
             RANK() OVER (ORDER BY SUM(p."points") DESC)::int AS "rank"
      FROM "Prediction" AS p
      JOIN "Innings" AS i ON i."id" = p."inningsId"
      JOIN "User" AS u ON u."id" = p."userId"
      WHERE i."matchId" = ${matchId}
      GROUP BY p."userId", u."name"
    )
    SELECT m."id" AS "matchId", totals."userId", totals."name", totals."points",
           totals."predictionCount", totals."rank"
    FROM "Match" AS m
    LEFT JOIN totals ON TRUE
    WHERE m."id" = ${matchId}
    ORDER BY totals."rank" ASC NULLS LAST, totals."name" ASC, totals."userId" ASC
  `
  if (rows.length === 0) return null
  return {
    matchId: rows[0].matchId,
    leaderboard: rows.filter((row) => row.userId !== null).map((row) => ({
      rank: row.rank,
      user: { id: row.userId, name: row.name },
      points: row.points,
      predictions: row.predictionCount,
    })),
  }
}
