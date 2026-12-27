import { Prisma } from '@prisma/client'
import { Router } from 'express'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { asyncHandler, HttpError } from '../errors.js'
import { startSimulator } from '../simulator/runner.js'
import { serializeBallEvent } from '../services/ballEvent.js'
import { parseSequence } from '../services/sequence.js'
import { logDiagnostic, measureDatabaseOperation, runMeasuredTransaction } from '../diagnostics.js'
import { z } from 'zod'
import { formatPredictionHistory, predictionBucketName, readLeaderboardRows } from '../services/predictions.js'
import { publishMatchEvent } from '../services/ballBus.js'
import { createChatRateLimiter } from '../services/chatRateLimit.js'
import { createChatModerator } from '../services/chatModeration.js'
import { createAskMatchService, createAskRateLimiter, MAX_QUESTION_LENGTH } from '../services/askMatch.js'

const predictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(20),
  bucket: z.enum(['0-5', '6-10', '11+']),
}).strict()
const chatMessageSchema = z.object({ text: z.string().trim().min(1).max(500) }).strict()
const MAX_MESSAGE_ID = 2_147_483_647
const moderationSchema = z.object({ action: z.enum(['approve', 'reject']) }).strict()
const askQuestionSchema = z.object({ question: z.string().trim().min(3).max(MAX_QUESTION_LENGTH) }).strict()

function parseChatPage(query) {
  const parsed = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    order: z.literal('published').optional(),
    beforeId: z.coerce.number().int().positive().max(MAX_MESSAGE_ID).optional(),
    afterId: z.coerce.number().int().min(0).max(MAX_MESSAGE_ID).optional(),
  }).strict().safeParse(query)
  if (!parsed.success || (parsed.data.beforeId !== undefined && parsed.data.afterId !== undefined)) {
    throw new HttpError(400, 'Chat pagination requires a valid limit and at most one positive message cursor')
  }
  return parsed.data
}

function serializeChatMessage(row) {
  return {
    id: row.id,
    matchId: row.matchId,
    text: row.text,
    createdAt: row.createdAt,
    moderationStatus: row.moderationStatus,
    ...(row.publicationId ? { publicationId: row.publicationId } : {}),
    user: { id: row.user.id, name: row.user.name },
  }
}

function parseMessageId(value) {
  if (!/^[1-9]\d*$/.test(value)) throw new HttpError(400, 'Message ID must be a positive integer')
  const id = Number(value)
  if (id > MAX_MESSAGE_ID) throw new HttpError(400, 'Message ID is outside the supported range')
  return id
}

function oversFromLegalBalls(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`
}

function ratePerOver(runs, legalBalls) {
  return legalBalls === 0 ? 0 : Number(((runs * 6) / legalBalls).toFixed(2))
}

function formatInningsScore(innings, match) {
  const bowlingTeam = innings.battingTeamId === match.teamAId ? match.teamB : match.teamA
  return {
    id: innings.id,
    cycle: innings.cycle,
    number: innings.number,
    status: innings.status,
    battingTeam: innings.battingTeam,
    bowlingTeam: {
      id: bowlingTeam.id,
      name: bowlingTeam.name,
      code: bowlingTeam.code,
    },
    runs: innings.runs,
    wickets: innings.wickets,
    legalBalls: innings.legalBalls,
    overs: oversFromLegalBalls(innings.legalBalls),
    runRate: ratePerOver(innings.runs, innings.legalBalls),
    target: innings.target,
    result: innings.result,
    completedAt: innings.completedAt,
  }
}

function formatCycleSummary(innings, match) {
  const ordered = [...innings].sort((a, b) => a.number - b.number)
  const firstInnings = ordered.find((item) => item.number === 1)
  const finalInnings = ordered.find((item) => item.number === 2)
  if (!firstInnings || finalInnings?.status !== 'completed' || !finalInnings.result) return null
  return {
    cycle: finalInnings.cycle,
    status: 'completed',
    result: finalInnings.result,
    completedAt: finalInnings.completedAt,
    innings: ordered.map((item) => formatInningsScore(item, match)),
  }
}

function currentInningsFor(match) {
  const inCurrentCycle = match.innings.filter((innings) => innings.cycle === match.currentCycle)
  return inCurrentCycle.find((innings) => innings.status === 'live') ??
    [...inCurrentCycle].sort((a, b) => b.number - a.number)[0] ?? null
}

function formatMatch(match, includeInnings = false) {
  const current = currentInningsFor(match)
  const response = {
    id: match.id,
    status: match.status,
    currentCycle: match.currentCycle,
    lastSeq: match.lastSeq,
    createdAt: match.createdAt,
    updatedAt: match.updatedAt,
    teamA: match.teamA,
    teamB: match.teamB,
    scoreboard: current ? formatInningsScore(current, match) : null,
  }
  if (includeInnings) {
    response.innings = match.innings
      .filter((innings) => innings.cycle === match.currentCycle)
      .sort((a, b) => a.number - b.number)
      .map((innings) => formatInningsScore(innings, match))
    response.recentCycleSummaries = match.recentCycleSummaries ?? []
    response.inningsSummaries = match.inningsSummaries ?? []
    const completion = response.innings.find((innings) => innings.number === 2 && innings.status === 'completed' && innings.completedAt)
    response.nextCycleAt = completion?.completedAt ?? null
  }
  return response
}

function parseSince(value) {
  if (value === undefined) return 0
  try {
    return parseSequence(value)
  } catch {
    throw new HttpError(400, 'since must be a non-negative integer')
  }
}

function round2(value) {
  return Number(value.toFixed(2))
}

function createBattingRows(players, balls) {
  const rows = new Map(players.map((player) => [player.id, {
    player: { id: player.id, name: player.name },
    battingOrder: player.battingOrder,
    runs: 0,
    ballsFaced: 0,
    fours: 0,
    sixes: 0,
    dismissals: 0,
  }]))

  for (const ball of balls) {
    const batter = rows.get(ball.strikerId)
    if (!batter) continue
    batter.runs += ball.batRuns
    if (ball.extraType !== 'wide') batter.ballsFaced += 1
    if (ball.batRuns === 4) batter.fours += 1
    if (ball.batRuns === 6) batter.sixes += 1
    if (ball.isWicket) batter.dismissals += 1
  }

  return [...rows.values()].map((batter) => ({
    ...batter,
    strikeRate: batter.ballsFaced === 0 ? 0 : round2((batter.runs * 100) / batter.ballsFaced),
  }))
}

function createBowlingRows(players, balls) {
  const rows = new Map(players.filter((player) => player.isBowler).map((player) => [player.id, {
    player: { id: player.id, name: player.name },
    overs: 0,
    legalBalls: 0,
    runsConceded: 0,
    wickets: 0,
  }]))

  for (const ball of balls) {
    const bowler = rows.get(ball.bowlerId)
    if (!bowler) continue
    bowler.runsConceded += ball.batRuns + ball.extras
    if (ball.isLegal) bowler.legalBalls += 1
    if (ball.isWicket) bowler.wickets += 1
  }

  return [...rows.values()].map((bowler) => ({
    ...bowler,
    overs: oversFromLegalBalls(bowler.legalBalls),
    economy: ratePerOver(bowler.runsConceded, bowler.legalBalls),
  }))
}

export function createMatchRouter({
  prismaProvider,
  simulatorStarter = startSimulator,
  matchEventPublisher = publishMatchEvent,
  chatRateLimiter = createChatRateLimiter(),
  chatModerator = createChatModerator({
    groqKey: process.env.GROQ_API_KEY, openRouterKey: process.env.OPENROUTER_API_KEY,
    observe: ({ provider, result, ms }) => logDiagnostic({ event: 'chat.moderation', provider, result, durationMs: ms }),
  }),
  matchAsker = createAskMatchService({ prismaProvider }),
  askRateLimiter = createAskRateLimiter(),
}) {
  const router = Router()

  router.get('/', asyncHandler(async (req, res) => {
    // A single statement gives this public listing a consistent PostgreSQL
    // snapshot without holding an interactive transaction across relation reads.
    const matches = await measureDatabaseOperation(() => prismaProvider().$queryRaw`
      SELECT m."id", m."teamAId", m."teamBId", m."status", m."currentCycle", m."lastSeq", m."createdAt", m."updatedAt",
             jsonb_build_object('id', a."id", 'name', a."name", 'code', a."code") AS "teamA",
             jsonb_build_object('id', b."id", 'name', b."name", 'code', b."code") AS "teamB",
             COALESCE(jsonb_agg(jsonb_build_object(
               'id', i."id", 'cycle', i."cycle", 'number', i."number",
               'status', i."status", 'battingTeamId', i."battingTeamId",
               'battingTeam', jsonb_build_object('id', batting."id", 'name', batting."name", 'code', batting."code"),
               'runs', i."runs", 'wickets', i."wickets", 'legalBalls', i."legalBalls",
               'target', i."target", 'result', i."result", 'completedAt', i."completedAt" AT TIME ZONE 'UTC'
             ) ORDER BY i."number" ASC) FILTER (WHERE i."id" IS NOT NULL), '[]'::jsonb) AS "innings"
      FROM "Match" AS m
      JOIN "Team" AS a ON a."id" = m."teamAId"
      JOIN "Team" AS b ON b."id" = m."teamBId"
      LEFT JOIN "Innings" AS i ON i."matchId" = m."id" AND i."cycle" = m."currentCycle"
      LEFT JOIN "Team" AS batting ON batting."id" = i."battingTeamId"
      GROUP BY m."id", a."id", b."id"
      ORDER BY m."updatedAt" DESC, m."id" ASC
    `, { operation: 'http.matches.list', requestId: req.diagnosticRequestId, step: 'single_snapshot_query' })
    const shapedMatches = matches.map((match) => ({
      ...match,
      innings: match.innings.map((innings) => ({
        ...innings,
        completedAt: innings.completedAt ? new Date(innings.completedAt) : null,
      })),
    }))
    return res.json({ matches: shapedMatches.map((match) => formatMatch(match)) })
  }))

  router.post('/:id/ask', asyncHandler(async (req, res) => {
    const parsed = askQuestionSchema.safeParse(req.body)
    if (!parsed.success) throw new HttpError(400, `Question must contain 3 to ${MAX_QUESTION_LENGTH} characters`)
    const limit = askRateLimiter.consume(req.ip)
    if (!limit.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1_000))
      res.setHeader('Retry-After', String(retryAfterSeconds))
      throw new HttpError(429, 'Ask the Match is temporarily rate limited. Please try again shortly.', { retryAfterSeconds })
    }

    const result = await matchAsker(req.params.id, parsed.data.question, { requestId: req.diagnosticRequestId })
    if (result.status === 404) throw new HttpError(404, 'Match not found')
    return res.status(result.status).json({ answer: result.answer })
  }))

  router.get('/:id/scorecard', asyncHandler(async (req, res) => {
    const rows = await measureDatabaseOperation(() => prismaProvider().$queryRaw`
      WITH target_match AS (
        SELECT "id", "teamAId", "teamBId", "status", "currentCycle", "lastSeq"
        FROM "Match"
        WHERE "id" = ${req.params.id}
      ), team_data AS (
        SELECT t."id", t."name", t."code",
               COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                   'id', p."id", 'name', p."name", 'battingOrder', p."battingOrder", 'isBowler', p."isBowler"
                 ) ORDER BY p."battingOrder" ASC)
                 FROM "Player" AS p WHERE p."teamId" = t."id"
               ), '[]'::jsonb) AS "players"
        FROM target_match AS m
        JOIN "Team" AS t ON t."id" IN (m."teamAId", m."teamBId")
      ), innings_data AS (
        SELECT i."id", i."number", i."status", i."battingTeamId", i."runs", i."wickets",
               i."legalBalls", i."target", i."result",
               COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                   'strikerId', ball."strikerId", 'bowlerId', ball."bowlerId", 'batRuns', ball."batRuns",
                   'extras', ball."extras", 'extraType', ball."extraType", 'isLegal', ball."isLegal", 'isWicket', ball."isWicket"
                 ) ORDER BY ball."seq" ASC)
                 FROM "Ball" AS ball WHERE ball."inningsId" = i."id"
               ), '[]'::jsonb) AS "balls"
        FROM target_match AS m
        JOIN "Innings" AS i ON i."matchId" = m."id" AND i."cycle" = m."currentCycle"
      )
      SELECT m."id" AS "matchId", m."teamAId", m."teamBId", m."status", m."currentCycle" AS "cycle", m."lastSeq",
             (SELECT jsonb_agg(jsonb_build_object('id', t."id", 'name', t."name", 'code', t."code", 'players', t."players")
                               ORDER BY CASE WHEN t."id" = m."teamAId" THEN 0 ELSE 1 END) FROM team_data AS t) AS "teams",
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                 'id', i."id", 'number', i."number", 'status', i."status", 'battingTeamId', i."battingTeamId",
                 'runs', i."runs", 'wickets', i."wickets", 'legalBalls', i."legalBalls", 'target', i."target",
                 'result', i."result", 'balls', i."balls"
               ) ORDER BY i."number" ASC)
               FROM innings_data AS i
             ), '[]'::jsonb) AS "innings"
      FROM target_match AS m
    `, { operation: 'http.matches.scorecard', requestId: req.diagnosticRequestId, matchId: req.params.id, step: 'single_snapshot_query' })
    if (rows.length === 0) throw new HttpError(404, 'Match not found')

    const result = rows[0]
    const teamById = new Map(result.teams.map((team) => [team.id, team]))
    const teamA = teamById.get(result.teamAId)
    const teamB = teamById.get(result.teamBId)
    return res.json({
      matchId: result.matchId,
      status: result.status,
      cycle: result.cycle,
      lastSeq: result.lastSeq,
      innings: result.innings.map((innings) => {
        const battingTeam = teamById.get(innings.battingTeamId)
        const bowlingTeam = innings.battingTeamId === teamA.id ? teamB : teamA
        return {
          id: innings.id,
          number: innings.number,
          status: innings.status,
          battingTeam: { id: battingTeam.id, name: battingTeam.name, code: battingTeam.code },
          bowlingTeam: { id: bowlingTeam.id, name: bowlingTeam.name, code: bowlingTeam.code },
          runs: innings.runs,
          wickets: innings.wickets,
          legalBalls: innings.legalBalls,
          overs: oversFromLegalBalls(innings.legalBalls),
          runRate: ratePerOver(innings.runs, innings.legalBalls),
          target: innings.target,
          result: innings.result,
          batting: createBattingRows(battingTeam.players, innings.balls),
          bowling: createBowlingRows(bowlingTeam.players, innings.balls),
        }
      }),
    })
  }))

  router.get('/:id/balls', asyncHandler(async (req, res) => {
    const since = parseSince(req.query.since)
    const rows = await measureDatabaseOperation(() => prismaProvider().$queryRaw`
      SELECT true AS "matchExists", b."matchId", b."seq", b."cycle", i."number" AS "innings",
             b."overNumber", b."ballNumber",
             jsonb_build_object('id', striker."id", 'name', striker."name") AS "striker",
             jsonb_build_object('id', non_striker."id", 'name', non_striker."name") AS "nonStriker",
             jsonb_build_object('id', bowler."id", 'name', bowler."name") AS "bowler",
             b."batRuns", b."extras", b."extraType", b."isLegal", b."isWicket",
             b."inningsRuns", b."inningsWickets", b."legalBalls", b."createdAt",
             b."commentary", b."commentarySource"::text AS "commentarySource",
             b."commentaryFallbackReason", b."commentaryGeneratedAt"
      FROM "Match" AS m
      LEFT JOIN "Ball" AS b ON b."matchId" = m."id" AND b."seq" > ${since}
      LEFT JOIN "Innings" AS i ON i."id" = b."inningsId"
      LEFT JOIN "Player" AS striker ON striker."id" = b."strikerId"
      LEFT JOIN "Player" AS non_striker ON non_striker."id" = b."nonStrikerId"
      LEFT JOIN "Player" AS bowler ON bowler."id" = b."bowlerId"
      WHERE m."id" = ${req.params.id}
      ORDER BY b."seq" ASC
    `, { operation: 'http.matches.balls', requestId: req.diagnosticRequestId, matchId: req.params.id, step: 'single_ordered_history_query' })
    if (rows.length === 0) throw new HttpError(404, 'Match not found')
    const balls = rows.filter((row) => row.seq !== null).map((row) => ({
      ...serializeBallEvent({
        ...row,
        innings: { number: row.innings },
        overNumber: row.overNumber,
        ballNumber: row.ballNumber,
        createdAt: new Date(row.createdAt),
      }),
      commentary: row.commentary ?? null,
      commentarySource: row.commentarySource ?? null,
      commentaryFallbackReason: row.commentaryFallbackReason ?? null,
      commentaryGeneratedAt: row.commentaryGeneratedAt ? new Date(row.commentaryGeneratedAt).toISOString() : null,
    }))
    return res.json({ balls })
  }))

  router.get('/:id/predictions', requireAuth(prismaProvider), asyncHandler(async (req, res) => {
    const rows = await measureDatabaseOperation(() => prismaProvider().$queryRaw`
      SELECT m."id" AS "matchId", p."id" AS "predictionId", i."cycle", i."number" AS "innings",
             p."overNumber", p."bucket"::text AS "bucket", p."points", p."createdAt", p."settledAt",
             actual."deliveryCount", actual."actualRuns"
      FROM "Match" AS m
      LEFT JOIN "Prediction" AS p
        ON p."userId" = ${req.user.id}
       AND p."inningsId" IN (SELECT "id" FROM "Innings" WHERE "matchId" = m."id")
      LEFT JOIN "Innings" AS i ON i."id" = p."inningsId"
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS "deliveryCount",
               COALESCE(SUM(b."batRuns" + b."extras"), 0)::int AS "actualRuns"
        FROM "Ball" AS b
        WHERE p."id" IS NOT NULL AND b."inningsId" = p."inningsId" AND b."overNumber" = p."overNumber"
      ) AS actual ON TRUE
      WHERE m."id" = ${req.params.id}
      ORDER BY i."cycle" DESC, i."number" DESC, p."overNumber" DESC
    `, { operation: 'http.matches.predictions', requestId: req.diagnosticRequestId, matchId: req.params.id, step: 'user_prediction_history' })
    if (rows.length === 0) throw new HttpError(404, 'Match not found')
    return res.json({ predictions: formatPredictionHistory(rows) })
  }))

  router.get('/:id/leaderboard', asyncHandler(async (req, res) => {
    const snapshot = await measureDatabaseOperation(() => readLeaderboardRows(prismaProvider(), req.params.id), {
      operation: 'http.matches.leaderboard', requestId: req.diagnosticRequestId, matchId: req.params.id, step: 'single_ranked_aggregate_query',
    })
    if (!snapshot) throw new HttpError(404, 'Match not found')
    return res.json({ matchId: snapshot.matchId, leaderboard: snapshot.leaderboard })
  }))

  router.get('/:id/chat', asyncHandler(async (req, res) => {
    const { limit, beforeId, afterId, order } = parseChatPage(req.query)
    const prisma = prismaProvider()
    const match = await prisma.match.findUnique({ where: { id: req.params.id }, select: { id: true } })
    if (!match) throw new HttpError(404, 'Match not found')
    if (order === 'published') {
      // Legacy approvals retain their original IDs. The trigger allocates
      // a new ordered cursor only when a message actually becomes public.
      const position = Prisma.sql`COALESCE(m."publicationId", m.id)`
      const bound = afterId !== undefined ? Prisma.sql`AND ${position} > ${afterId}`
        : beforeId !== undefined ? Prisma.sql`AND ${position} < ${beforeId}` : Prisma.empty
      const rows = await prisma.$queryRaw`
        SELECT m.id, m."matchId", m.text, m."createdAt", m."moderationStatus", ${position} AS "publicationId",
          json_build_object('id', u.id, 'name', u.name) AS "user"
        FROM "Message" m JOIN "User" u ON u.id = m."userId"
        WHERE m."matchId" = ${req.params.id} AND m."moderationStatus" = 'approved' ${bound}
        ORDER BY ${position} ${afterId === undefined ? Prisma.sql`DESC` : Prisma.sql`ASC`} LIMIT ${limit + 1}
      `
      const messages = rows.slice(0, limit).map(serializeChatMessage)
      if (afterId === undefined) messages.reverse()
      const hasMore = rows.length > limit
      return res.json({ matchId: req.params.id, messages, hasMore,
        nextBeforeId: hasMore ? messages[0].publicationId : null,
        nextAfterId: hasMore && afterId !== undefined ? messages.at(-1).publicationId : null })
    }
    const cursor = beforeId ?? afterId
    const rows = await prisma.message.findMany({
      where: {
        matchId: req.params.id,
        moderationStatus: 'approved',
        ...(cursor === undefined ? {} : { id: { [beforeId === undefined ? 'gt' : 'lt']: cursor } }),
      },
      include: { user: { select: { id: true, name: true } } },
      orderBy: { id: afterId === undefined ? 'desc' : 'asc' },
      take: limit + 1,
    })
    const hasMore = rows.length > limit
    const selected = rows.slice(0, limit)
    if (beforeId !== undefined || (beforeId === undefined && afterId === undefined)) selected.reverse()
    const messages = selected.map(serializeChatMessage)
    return res.json({
      matchId: req.params.id,
      messages,
      hasMore,
      nextBeforeId: hasMore && messages.length ? messages[0].id : null,
      nextAfterId: afterId !== undefined && hasMore && messages.length ? messages.at(-1).id : null,
    })
  }))

  // Only the authenticated author can check these decisions. No private
  // message text, fan identifiers or rejection events enter the public stream.
  router.get('/:id/chat/status', requireAuth(prismaProvider), requireRole('fan'), asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const { ids } = req.query
    if (typeof ids !== 'string' || !/^[1-9]\d{0,9}(,[1-9]\d{0,9}){0,49}$/.test(ids)) {
      throw new HttpError(400, 'Expected up to 50 message IDs')
    }
    const messages = await prismaProvider().message.findMany({
      where: { matchId: req.params.id, userId: req.user.id, id: { in: ids.split(',').map(parseMessageId) } },
      select: { id: true, moderationStatus: true },
    })
    return res.json({ matchId: req.params.id, messages })
  }))

  router.get('/:id/chat/moderation', requireAuth(prismaProvider), requireRole('admin'), asyncHandler(async (req, res) => {
    const { limit, beforeId, afterId } = parseChatPage(req.query)
    if (afterId !== undefined) throw new HttpError(400, 'Moderation history supports only the beforeId cursor')
    const match = await prismaProvider().match.findUnique({ where: { id: req.params.id }, select: { id: true } })
    if (!match) throw new HttpError(404, 'Match not found')
    const rows = await prismaProvider().message.findMany({
      where: {
        matchId: req.params.id,
        moderationStatus: 'pending',
        ...(beforeId === undefined ? {} : { id: { lt: beforeId } }),
      },
      include: { user: { select: { id: true, name: true } } },
      orderBy: { id: 'desc' },
      take: limit + 1,
    })
    const hasMore = rows.length > limit
    const messages = rows.slice(0, limit).reverse().map(serializeChatMessage)
    return res.json({
      matchId: req.params.id,
      messages,
      hasMore,
      nextBeforeId: hasMore && messages.length ? messages[0].id : null,
    })
  }))

  router.patch('/:id/chat/:messageId/moderation', requireAuth(prismaProvider), requireRole('admin'), asyncHandler(async (req, res) => {
    const messageId = parseMessageId(req.params.messageId)
    const parsed = moderationSchema.safeParse(req.body)
    if (!parsed.success) throw new HttpError(400, 'Moderation action must be approve or reject')
    const moderationStatus = parsed.data.action === 'approve' ? 'approved' : 'rejected'
    const prisma = prismaProvider()
    const update = await prisma.message.updateMany({
      where: { id: messageId, matchId: req.params.id, moderationStatus: 'pending' },
      data: { moderationStatus },
    })

    const row = await prisma.message.findUnique({
      where: { id: messageId },
      include: { user: { select: { id: true, name: true } } },
    })
    if (!row || row.matchId !== req.params.id) throw new HttpError(404, 'Pending chat message not found')
    if (update.count === 0 && row.moderationStatus !== moderationStatus) {
      throw new HttpError(409, 'This chat message has already been moderated')
    }

    const message = serializeChatMessage(row)
    if (update.count > 0 && moderationStatus === 'approved') {
      matchEventPublisher({ type: 'chat_message', matchId: req.params.id, message })
    }
    return res.json({ message })
  }))

  // The client keeps the UUID on ambiguous transport failures. Coalesce
  // concurrent retries here and use the database unique key across restarts.
  const inFlight = new Map()
  const author = { user: { select: { id: true, name: true } } }
  function previous(row, text) {
    if (row.text !== text) throw new HttpError(409, 'Message key already used')
    if (row.moderationStatus === 'rejected') throw new HttpError(422, 'Message was blocked by chat moderation')
    return serializeChatMessage(row)
  }

  async function postMessage({ matchId, userId, clientMessageId }, text) {
    const prisma = prismaProvider()
    const lookup = () => prisma.message.findUnique({
      where: { matchId_userId_clientMessageId: { matchId, userId, clientMessageId } }, include: author,
    })
    if (clientMessageId) {
      const existing = await lookup()
      if (existing) return previous(existing, text)
    }

    let decision
    try {
      decision = await chatModerator(text)
    } catch {
      decision = { decision: 'review' }
    }
    if (decision?.decision === 'abusive') throw new HttpError(422, 'Message was blocked by chat moderation')
    const moderationStatus = decision?.decision === 'safe' ? 'approved' : 'pending'
    let row
    try {
      row = await prisma.message.create({
        data: { matchId, userId, text, moderationStatus, ...(clientMessageId ? { clientMessageId } : {}) },
        include: author,
      })
    } catch (error) {
      if (error?.code === 'P2003') throw new HttpError(404, 'Match not found')
      if (clientMessageId && error?.code === 'P2002') {
        const existing = await lookup()
        if (existing) return previous(existing, text)
      }
      throw error
    }
    const message = serializeChatMessage(row)
    if (message.moderationStatus === 'approved') matchEventPublisher({ type: 'chat_message', matchId, message })
    return message
  }

  router.post('/:id/chat', requireAuth(prismaProvider), requireRole('fan'), asyncHandler(async (req, res) => {
    const parsed = chatMessageSchema.safeParse(req.body)
    if (!parsed.success) throw new HttpError(400, 'Message must contain 1 to 500 characters')
    const clientMessageId = req.get('Idempotency-Key')?.toLowerCase()
    if (clientMessageId !== undefined && !z.uuidv4().safeParse(clientMessageId).success) {
      throw new HttpError(400, 'Invalid message key')
    }
    const identity = { matchId: req.params.id, userId: req.user.id, clientMessageId }
    const key = clientMessageId && JSON.stringify(identity)
    const pending = key && inFlight.get(key)
    const { text } = parsed.data
    if (pending) {
      if (pending.text !== text) throw new HttpError(409, 'Message key already used')
      return res.status(201).json({ message: await pending.operation })
    }
    const limit = chatRateLimiter.consume(req.user.id)
    if (!limit.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil(limit.retryAfterMs / 1000))
      res.setHeader('Retry-After', String(retryAfterSeconds))
      throw new HttpError(429, 'You are sending messages too quickly. Please wait before trying again.', { retryAfterSeconds })
    }
    const operation = postMessage(identity, text)
    if (key) inFlight.set(key, { text, operation })
    try {
      return res.status(201).json({ message: await operation })
    } finally {
      if (key) inFlight.delete(key)
    }
  }))

  router.post('/:id/predictions', requireAuth(prismaProvider), asyncHandler(async (req, res) => {
    const parsed = predictionSchema.safeParse(req.body)
    if (!parsed.success) throw new HttpError(400, 'Invalid prediction request', parsed.error.issues)
    const input = parsed.data

    try {
      const prediction = await runMeasuredTransaction(prismaProvider(), async (tx) => {
        // This row lock serializes a prediction with simulator delivery commits.
        const matches = await measureDatabaseOperation(() => tx.$queryRaw`
          SELECT "id", "currentCycle", "status", "simulatorState"
          FROM "Match"
          WHERE "id" = ${req.params.id}
          FOR UPDATE
        `, { operation: 'prediction.submit', requestId: req.diagnosticRequestId, matchId: req.params.id, step: 'match_lock' })
        const match = matches[0]
        if (!match) throw new HttpError(404, 'Match not found')
        if (match.status !== 'live') throw new HttpError(409, 'Prediction window is closed')

        const state = match.simulatorState
        if (!state || state.cycle !== match.currentCycle || state.inningsNumber !== input.innings || !state.inningsId) {
          throw new HttpError(409, 'Prediction is not for the active innings')
        }
        const innings = await tx.innings.findUnique({
          where: { id: state.inningsId },
          select: { id: true, matchId: true, cycle: true, number: true, status: true },
        })
        if (!innings || innings.matchId !== match.id || innings.cycle !== match.currentCycle || innings.number !== input.innings || innings.status !== 'live') {
          throw new HttpError(409, 'Prediction window is closed')
        }

        const currentOver = Math.floor(state.legalBalls / 6) + 1
        const currentOverStarted = await tx.ball.findFirst({
          where: { inningsId: innings.id, overNumber: currentOver },
          select: { id: true },
        })
        const openOver = currentOverStarted ? currentOver + 1 : currentOver
        if (input.over !== openOver || openOver > 20) {
          throw new HttpError(409, 'Predictions are accepted only before the next over starts')
        }

        return tx.prediction.create({
          data: {
            userId: req.user.id,
            inningsId: innings.id,
            overNumber: input.over,
            bucket: predictionBucketName(input.bucket),
          },
          select: { id: true, bucket: true, points: true, settledAt: true },
        })
      }, { operation: 'prediction.submit', requestId: req.diagnosticRequestId, matchId: req.params.id })

      return res.status(201).json({
        prediction: {
          id: prediction.id,
          innings: input.innings,
          over: input.over,
          bucket: input.bucket,
          points: prediction.points,
          settled: prediction.settledAt !== null,
        },
      })
    } catch (error) {
      if (error?.code === 'P2002') throw new HttpError(409, 'A prediction for this over already exists')
      throw error
    }
  }))

  router.get('/:id', asyncHandler(async (req, res) => {
    const rows = await measureDatabaseOperation(() => prismaProvider().$queryRaw`
      WITH target_match AS (
        SELECT "id", "teamAId", "teamBId", "currentCycle", "lastSeq", "status", "createdAt", "updatedAt"
        FROM "Match"
        WHERE "id" = ${req.params.id}
      ), recent_innings AS (
        SELECT i."id", i."cycle", i."number", i."status", i."battingTeamId", i."runs", i."wickets",
               i."legalBalls", i."target", i."result", i."completedAt",
               batting."id" AS "battingResolvedId", batting."name" AS "battingResolvedName",
               batting."code" AS "battingResolvedCode"
        FROM target_match AS m
        JOIN "Innings" AS i ON i."matchId" = m."id" AND i."cycle" <= m."currentCycle"
        JOIN "Team" AS batting ON batting."id" = i."battingTeamId"
        ORDER BY i."cycle" DESC, i."number" DESC
        LIMIT 42
      ), recent_innings_summaries AS (
        SELECT s."matchId", s."cycle", s."inningsNumber", s."highlights", s."source",
               s."fallbackReason", s."generatedAt"
        FROM target_match AS m
        JOIN "InningsSummary" AS s ON s."matchId" = m."id"
        ORDER BY s."cycle" DESC, s."inningsNumber" DESC
        LIMIT 40
      )
      SELECT m."id", m."teamAId", m."teamBId", m."currentCycle", m."lastSeq", m."status", m."createdAt", m."updatedAt",
             jsonb_build_object('id', a."id", 'name', a."name", 'code', a."code") AS "teamA",
             jsonb_build_object('id', b."id", 'name', b."name", 'code', b."code") AS "teamB",
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                 'id', i."id", 'cycle', i."cycle", 'number', i."number", 'status', i."status",
                 'battingTeamId', i."battingTeamId",
                 'battingTeam', jsonb_build_object('id', i."battingResolvedId", 'name', i."battingResolvedName", 'code', i."battingResolvedCode"),
                 'runs', i."runs", 'wickets', i."wickets", 'legalBalls', i."legalBalls",
                 'target', i."target", 'result', i."result", 'completedAt', i."completedAt" AT TIME ZONE 'UTC'
               ) ORDER BY i."cycle" DESC, i."number" DESC)
               FROM recent_innings AS i
             ), '[]'::jsonb) AS "innings",
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object(
                 'matchId', s."matchId", 'cycle', s."cycle", 'innings', s."inningsNumber",
                 'highlights', s."highlights", 'source', s."source"::text,
                 'fallbackReason', s."fallbackReason", 'generatedAt', s."generatedAt"
               ) ORDER BY s."cycle" DESC, s."inningsNumber" DESC)
               FROM recent_innings_summaries AS s
             ), '[]'::jsonb) AS "inningsSummaries"
      FROM target_match AS m
      JOIN "Team" AS a ON a."id" = m."teamAId"
      JOIN "Team" AS b ON b."id" = m."teamBId"
    `, { operation: 'http.matches.detail', requestId: req.diagnosticRequestId, matchId: req.params.id, step: 'single_snapshot_query' })
    if (rows.length === 0) throw new HttpError(404, 'Match not found')

    const result = {
      ...rows[0],
      innings: rows[0].innings.map((innings) => ({
        ...innings,
        completedAt: innings.completedAt ? new Date(innings.completedAt) : null,
      })),
      inningsSummaries: (rows[0].inningsSummaries ?? []).map((summary) => ({
        ...summary,
        generatedAt: summary.generatedAt instanceof Date ? summary.generatedAt.toISOString() : new Date(summary.generatedAt).toISOString(),
      })),
    }
    const currentInnings = result.innings.filter((item) => item.cycle === result.currentCycle)
    const previousByCycle = new Map()
    for (const item of result.innings) {
      if (item.cycle >= result.currentCycle) continue
      const cycleInnings = previousByCycle.get(item.cycle) ?? []
      cycleInnings.push(item)
      previousByCycle.set(item.cycle, cycleInnings)
    }
    result.innings = currentInnings
    result.recentCycleSummaries = [...previousByCycle.values()]
      .map((cycleInnings) => formatCycleSummary(cycleInnings, result))
      .filter(Boolean)
      .sort((a, b) => b.cycle - a.cycle)

    return res.json(formatMatch(result, true))
  }))

  router.post('/:id/simulate', requireAuth(prismaProvider), requireRole('admin'), asyncHandler(async (req, res) => {
    const started = await simulatorStarter(req.params.id)
    if (!started) throw new HttpError(409, 'Simulator is already running')
    return res.status(202).json({ status: 'started', matchId: req.params.id })
  }))

  return router
}
