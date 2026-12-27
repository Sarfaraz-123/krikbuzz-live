import { serializeBallEvent } from './ballEvent.js'
import { readLeaderboardRows } from './predictions.js'
import { logSafeError } from '../logging.js'

// Render routes traffic to a healthy replacement BEFORE stopping the owner.
// During this bounded overlap follow PostgreSQL, never a speculative tick.
// Use the waiting lock session for reads so timeouts also fail startup closed.
export function createDeploymentRelay(hub, prisma) {
  let cursor
  let lastSummary
  let lastAdvance
  let rankings = Promise.resolve()
  const pending = new Set()
  const read = (client, text, values) => client.query({ text, values, query_timeout: 5_000 })

  async function poll(client) {
    if (cursor === undefined) {
      const { rows } = await read(client, `
        SELECT "lastSeq", COALESCE((SELECT MAX(id) FROM "InningsSummary" WHERE "matchId" = 'demo'), 0) AS summary
        FROM "Match" WHERE id = 'demo'`)
      if (!rows.length) throw new Error('Missing demo match during handoff')
      cursor = rows[0].lastSeq
      lastSummary = rows[0].summary
      // Track outstanding text from before the replacement started.
      const recent = await read(client, `
        SELECT seq FROM "Ball" WHERE "matchId" = 'demo' AND seq BETWEEN $1 AND $2
        AND "commentarySource" IS NULL`, [Math.max(1, cursor - 49), cursor])
      for (const { seq } of recent.rows) pending.add(seq)
      return
    }

    const { rows } = await read(client, `
      SELECT b.*, b."createdAt" AT TIME ZONE 'UTC' AS "createdAt",
        b."commentaryGeneratedAt" AT TIME ZONE 'UTC' AS "commentaryGeneratedAt",
        i.number AS innings, i.status AS "inningsStatus",
        json_build_object('id', a.id, 'name', a.name) AS striker,
        json_build_object('id', n.id, 'name', n.name) AS "nonStriker",
        json_build_object('id', p.id, 'name', p.name) AS bowler
      FROM "Ball" b JOIN "Innings" i ON i.id = b."inningsId"
      JOIN "Player" a ON a.id = b."strikerId"
      JOIN "Player" n ON n.id = b."nonStrikerId"
      JOIN "Player" p ON p.id = b."bowlerId"
      WHERE b."matchId" = 'demo' AND b.seq > $1 - 100
        AND (b.seq > $1 OR (b.seq = ANY($2::int[]) AND b."commentarySource" IS NOT NULL))
      ORDER BY b.seq`, [cursor, [...pending]])
    for (const row of rows) {
      if (row.seq > cursor) {
        if (row.seq !== cursor + 1) throw new Error('Missing persisted delivery during handoff')
        const ball = serializeBallEvent(row, row.innings)
        hub.broadcastBall(ball)
        cursor = row.seq
        lastAdvance = performance.now()
        if ((ball.isLegal && ball.ball === 6) || row.inningsStatus === 'completed') {
          rankings = rankings.then(async () => {
            const snapshot = await readLeaderboardRows(prisma, 'demo')
            if (snapshot) hub.broadcastMatchEvent({
              type: 'leaderboard_update', ...snapshot, cycle: ball.cycle, innings: ball.innings,
              over: ball.over, lastSeq: ball.seq,
            })
          }).catch((error) => logSafeError('Standby leaderboard refresh failed', error))
        }
      }
      if (!row.commentarySource) pending.add(row.seq)
      else {
        pending.delete(row.seq)
        const event = hub.serializeCommentaryUpdate(row)
        if (event) hub.broadcastMatchEvent(event)
      }
    }
    for (const seq of pending) if (seq <= cursor - 100) pending.delete(seq)
    const summaries = await read(client, `
      SELECT *, "generatedAt" AT TIME ZONE 'UTC' AS "generatedAt" FROM "InningsSummary" WHERE "matchId" = 'demo' AND id > $1 ORDER BY id`, [lastSummary])
    for (const row of summaries.rows) {
      const event = hub.serializeInningsSummary(row)
      if (event) hub.broadcastMatchEvent(event)
      lastSummary = row.id
    }
  }

  return {
    poll,
    // Re-read after the grant. A commit can land between retries.
    catchUp: (client) => cursor === undefined ? undefined : poll(client),
    ready: () => lastAdvance !== undefined && performance.now() - lastAdvance < 5_000,
  }
}
