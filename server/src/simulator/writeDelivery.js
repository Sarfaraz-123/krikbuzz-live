import { Prisma } from '@prisma/client'
import { measureDatabaseOperation } from '../diagnostics.js'

// A data-modifying CTE reads the snapshot from before the statement. Add the
// new delivery exactly once via RETURNING, including wides and no-balls.
function settlement(inningsId, over, closeInnings) {
  return Prisma.sql`
    , actual AS (
      SELECT CASE WHEN runs <= 5 THEN 0 WHEN runs <= 10 THEN 1 ELSE 2 END AS bucket
      FROM (
        SELECT COALESCE(SUM("batRuns" + extras), 0) +
               (SELECT "batRuns" + extras FROM inserted) AS runs
        FROM "Ball" WHERE "inningsId" = ${inningsId} AND "overNumber" = ${over}
      ) score
    ), settled AS (
      UPDATE "Prediction" p
      SET points = CASE
        WHEN p."overNumber" <> ${over} THEN 0
        WHEN p.bucket::text = (ARRAY['0-5','6-10','11+'])[actual.bucket + 1] THEN 10
        WHEN p.bucket::text = '6-10' OR actual.bucket = 1 THEN 3 ELSE 0 END,
        "settledAt" = CURRENT_TIMESTAMP
      FROM actual
      WHERE p."inningsId" = ${inningsId} AND p."settledAt" IS NULL
        AND (p."overNumber" = ${over} OR ${closeInnings})
        AND EXISTS (SELECT 1 FROM inserted)
      RETURNING p.id
    )`
}

// On ordinary deliveries this is one implicit PostgreSQL transaction. An
// optimistic snapshot is only a proposal. Lock and verify it before any DML.
// Innings boundaries take an earlier lock so any in-flight prediction is visible
// to the settlement statement under READ COMMITTED.
export async function writeDelivery(tx, { matchId, operationId, state, ball, nextState, result, matchCompleted, settle, atomic }) {
  const startChase = result !== null && !matchCompleted
  const standings = settle ? settlement(state.inningsId, ball.overNumber, result !== null) : Prisma.empty
  const completedAt = result === null ? null : new Date()
  const [saved] = await measureDatabaseOperation(() => tx.$queryRaw`
    WITH locked AS MATERIALIZED (
      SELECT m.id FROM "Match" m
      WHERE m.id = ${matchId} AND m."lastSeq" = ${ball.seq - 1}
        AND m."currentCycle" = ${state.cycle} AND m.status = 'live'
        AND m."simulatorState" = ${JSON.stringify(state)}::jsonb
      FOR UPDATE OF m
    ), checked AS MATERIALIZED (
      SELECT id, clock_timestamp() AS acquired FROM locked
    ), scored AS (
      UPDATE "Innings" SET runs = ${ball.inningsRuns}, wickets = ${ball.inningsWickets},
        "legalBalls" = ${ball.legalBalls}, result = ${result}::text,
        "completedAt" = ${completedAt}::timestamp,
        status = ${result === null ? 'live' : 'completed'}::"InningsStatus"
      WHERE id = ${state.inningsId} AND "matchId" = (SELECT id FROM checked) AND status = 'live'
        AND cycle = ${state.cycle} AND number = ${state.inningsNumber}
        AND runs = ${state.runs} AND wickets = ${state.wickets} AND "legalBalls" = ${state.legalBalls}
      RETURNING id
    ), chase AS (
      INSERT INTO "Innings" ("matchId", cycle, number, "battingTeamId", target)
      SELECT ${matchId}, ${state.cycle}, 2, ${state.bowlingTeamId}, ${ball.inningsRuns + 1}
      FROM scored WHERE ${startChase} RETURNING id
    ), advanced AS (
      UPDATE "Match" SET "lastSeq" = ${ball.seq}, "updatedAt" = CURRENT_TIMESTAMP,
        status = ${matchCompleted ? 'completed' : 'live'}::"MatchStatus",
        "simulatorState" = jsonb_set(${JSON.stringify(nextState)}::jsonb, '{inningsId}',
          to_jsonb(COALESCE((SELECT id FROM chase), (SELECT id FROM scored))))
      WHERE id = (SELECT id FROM checked) AND EXISTS (SELECT 1 FROM scored)
      RETURNING id
    ), inserted AS (
      INSERT INTO "Ball" ("matchId", seq, cycle, "inningsId", "overNumber", "ballNumber",
        "strikerId", "nonStrikerId", "bowlerId", "batRuns", extras, "extraType", "isLegal",
        "isWicket", "inningsRuns", "inningsWickets", "legalBalls")
      SELECT advanced.id, ${ball.seq}, ${state.cycle}, ${state.inningsId}, ${ball.overNumber},
        ${ball.ballNumber}, ${state.strikerId}, ${state.nonStrikerId}, ${state.bowlerId},
        ${ball.batRuns}, ${ball.extras}, ${ball.extraType}::"ExtraType", ${ball.isLegal},
        ${ball.isWicket}, ${ball.inningsRuns}, ${ball.inningsWickets}, ${ball.legalBalls}
      FROM advanced RETURNING id, "createdAt", "batRuns", extras
    ) ${standings}
    SELECT inserted.id, inserted."createdAt",
      ${settle ? Prisma.sql`EXISTS (SELECT 1 FROM settled)` : Prisma.sql`false`} AS settled,
      (EXTRACT(EPOCH FROM checked.acquired - statement_timestamp()) * 1000)::float8 AS "lockMs",
      (EXTRACT(EPOCH FROM clock_timestamp() - checked.acquired) * 1000)::float8 AS "serverMs"
    FROM inserted CROSS JOIN checked
  `, { operation: 'simulator.delivery', operationId, step: atomic ? 'atomic_delivery' : 'delivery_write', matchId })
  if (!saved) throw new Error('Delivery did not advance the expected innings and match')
  return saved
}
