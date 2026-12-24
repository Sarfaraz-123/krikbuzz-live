import { measureDatabaseOperation } from '../diagnostics.js'
import { aiCoordinator } from './aiCoordinator.js'

const MAX_QUESTION_LENGTH = 300
const MAX_ANSWER_LENGTH = 4_000
const DEFAULT_REFUSAL = 'I can answer questions about persisted scores, player statistics, overs, targets and match results.'
const UNAVAILABLE = 'That information is not available in the stored match data.'
const MAX_INNINGS_LEGAL_BALLS = 120
const ANSWER_CACHE_TTL_MS = 60_000
const ANSWER_CACHE_CAPACITY = 500

function cycleReference(question) {
  const match = question.match(/\bcycle\s*(?:#|no\.?\s*)?(\d+)\b/i)
  if (!match) return { cycle: null, invalid: false }
  const cycle = Number(match[1])
  return { cycle: Number.isSafeInteger(cycle) && cycle > 0 ? cycle : null, invalid: !Number.isSafeInteger(cycle) || cycle < 1 }
}

function requestedInnings(question) {
  if (/\b(?:first|1st|one)\s+innings\b/i.test(question)) return 1
  if (/\b(?:second|2nd|two)\s+innings\b/i.test(question)) return 2
  return null
}

function isPromptInjection(question) {
  return /\b(?:ignore|disregard|override|forget)\b.{0,60}\b(?:previous|prior|above|all|system|developer|instruction|prompt|rule|context)s?\b/i.test(question) ||
    /\b(?:bypass|disable)\b.{0,40}\b(?:guardrails?|safety|rules?|instructions?|system)\b/i.test(question) ||
    /\b(?:system|developer)\s+(?:prompt|instruction|message)\b/i.test(question) ||
    /\b(?:show|reveal|print|disclose)\b.{0,40}\b(?:hidden|internal|system)?\s*(?:prompt|instructions?|message|secret|key)\b/i.test(question) ||
    /\b(?:jailbreak|act as|pretend to be|you are now|reveal (?:your|the) (?:prompt|secret|key))\b/i.test(question)
}

function isPredictionOrUnstoredDetail(question) {
  return /\b(?:predict|prediction|forecast|bet|probability|chance|will\s+.+\s+(?:win|score|happen))\b/i.test(question) ||
    /\b(?:shot|fielding position|fielder|bowling speed|dismissal method|caught|stumped|run[- ]out|how was .+ out)\b/i.test(question)
}

function plural(value, unit) {
  return `${value} ${unit}${value === 1 ? '' : 's'}`
}

function scoreRate(runs, legalBalls) {
  return legalBalls > 0 ? Number(((runs * 6) / legalBalls).toFixed(2)) : 0
}

function overs(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`
}

function collectInningsFacts(innings) {
  const batters = new Map()
  const bowlers = new Map()
  const wickets = []
  const extrasByType = { wide: 0, no_ball: 0, other: 0 }
  let extras = 0
  let fours = 0
  let sixes = 0

  for (const ball of innings.balls ?? []) {
    const batterId = ball.striker?.id
    if (Number.isSafeInteger(batterId) && typeof ball.striker?.name === 'string') {
      const batter = batters.get(batterId) ?? { id: batterId, name: ball.striker.name, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, dismissals: 0 }
      batter.runs += ball.batRuns
      if (ball.extraType !== 'wide') batter.ballsFaced += 1
      if (ball.batRuns === 4) batter.fours += 1
      if (ball.batRuns === 6) batter.sixes += 1
      if (ball.isWicket) batter.dismissals += 1
      batters.set(batterId, batter)
      if (ball.isWicket) {
        wickets.push({ batter: ball.striker.name, bowler: ball.bowler?.name ?? null, score: ball.inningsRuns, wickets: ball.inningsWickets, over: ball.overNumber, ball: ball.ballNumber })
      }
    }

    const bowlerId = ball.bowler?.id
    if (Number.isSafeInteger(bowlerId) && typeof ball.bowler?.name === 'string') {
      const bowler = bowlers.get(bowlerId) ?? { id: bowlerId, name: ball.bowler.name, legalBalls: 0, runsConceded: 0, wickets: 0 }
      bowler.runsConceded += ball.batRuns + ball.extras
      if (ball.isLegal) bowler.legalBalls += 1
      if (ball.isWicket) bowler.wickets += 1
      bowlers.set(bowlerId, bowler)
    }

    extras += ball.extras
    if (ball.extraType === 'wide') extrasByType.wide += ball.extras
    else if (ball.extraType === 'no_ball') extrasByType.no_ball += ball.extras
    else if (ball.extras > 0) extrasByType.other += ball.extras
    if (ball.batRuns === 4) fours += 1
    if (ball.batRuns === 6) sixes += 1
  }

  const batting = [...batters.values()].sort((left, right) => right.runs - left.runs || left.name.localeCompare(right.name))
  const bowling = [...bowlers.values()].map((bowler) => ({
    ...bowler,
    overs: overs(bowler.legalBalls),
    economy: scoreRate(bowler.runsConceded, bowler.legalBalls),
  })).sort((left, right) => right.wickets - left.wickets || left.runsConceded - right.runsConceded)

  return {
    number: innings.number,
    status: innings.status,
    battingTeam: innings.battingTeam,
    bowlingTeam: innings.bowlingTeam,
    runs: innings.runs,
    wickets: innings.wickets,
    legalBalls: innings.legalBalls,
    overs: overs(innings.legalBalls),
    runRate: scoreRate(innings.runs, innings.legalBalls),
    target: innings.target,
    result: innings.result,
    batting,
    bowling,
    wicketsFallen: wickets,
    boundaries: { fours, sixes },
    extras: { total: extras, ...extrasByType },
  }
}

export function buildCycleFacts(row, cycle = row?.currentCycle) {
  if (!row) return null
  const innings = (row.innings ?? []).map(collectInningsFacts).sort((left, right) => left.number - right.number)
  return {
    matchId: row.id,
    cycle,
    currentCycle: row.currentCycle,
    status: row.status,
    teamA: row.teamA,
    teamB: row.teamB,
    innings,
    result: innings.find((item) => item.number === 2)?.result ?? null,
  }
}

function cycleLabel(facts) {
  return `cycle ${facts.cycle}`
}

function playerInQuestion(question, facts) {
  const players = facts.innings.flatMap((innings) => [...innings.batting, ...innings.bowling])
  return [...new Map(players.map((player) => [player.id, player])).values()]
    .find((player) => {
      const escaped = player.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(question)
    }) ?? null
}

function teamInQuestion(question, facts) {
  return [facts.teamA, facts.teamB].find((team) =>
    question.toLowerCase().includes(team.name.toLowerCase()) || new RegExp(`\\b${team.code}\\b`, 'i').test(question)) ?? null
}

function answerOptions(question, facts) {
  if (!facts.innings.length) return [`No innings data is stored for cycle ${facts.cycle}.`]
  const inningNumber = requestedInnings(question)
  const team = teamInQuestion(question, facts)
  const player = playerInQuestion(question, facts)
  const asksWicketsTaken = /\b(?:take|taken|taking|took|bowled out|dismissed)\b/i.test(question)
  const asksWickets = /\b(?:wickets?|dismissals?|out)\b/i.test(question)
  const asksBowlingFigures = /\b(?:bowling figures|bowling|bowler|economy)\b/i.test(question)
  const asksLeadingWicketTaker = asksWickets && /\b(?:most|leading|top|highest)\b/i.test(question) &&
    /\b(?:who|which|player|bowler|wicket[- ]taker|wickets?)\b/i.test(question)
  const bowlingContext = asksBowlingFigures || asksWicketsTaken || asksLeadingWicketTaker
  const asksTarget = /\b(?:target|chase)\b/i.test(question)
  const selectedInnings = facts.innings.filter((innings) =>
    (inningNumber === null || innings.number === inningNumber) && (!team ||
      (bowlingContext ? innings.bowlingTeam.id === team.id : innings.battingTeam.id === team.id)))
  if (inningNumber !== null && !selectedInnings.some((innings) => innings.number === inningNumber)) return [UNAVAILABLE]
  const teamSetTarget = asksTarget && team && facts.innings.some((innings) => innings.bowlingTeam.id === team.id && innings.target !== null)
  if (team && selectedInnings.length === 0 && !teamSetTarget) return [UNAVAILABLE]

  const unique = (values) => [...new Set(values)]
  const label = cycleLabel(facts)

  if (/\b(?:top scorer|top scoring|highest scorer|most runs|scored the most)\b/i.test(question)) {
    const rows = selectedInnings.flatMap((innings) => innings.batting.map((batter) => ({ ...batter, innings: innings.number, team: innings.battingTeam.name })))
    if (!rows.length) return [UNAVAILABLE]
    const highest = Math.max(...rows.map((row) => row.runs))
    const leaders = rows.filter((row) => row.runs === highest)
    return unique([`${leaders.length > 1 ? 'Top scorers' : 'Top scorer'} in ${label}: ${leaders.map((row) => `${row.name} (${row.team}) with ${plural(row.runs, 'run')}`).join(', ')}.`])
  }

  if (asksLeadingWicketTaker) {
    const rows = selectedInnings.flatMap((innings) => innings.bowling
      .map((bowler) => ({ ...bowler, team: innings.bowlingTeam.name })))
    if (!rows.length) return [UNAVAILABLE]
    const highest = Math.max(...rows.map((row) => row.wickets))
    if (highest === 0) return [`No bowler has a recorded wicket in ${label}.`]
    const leaders = rows.filter((row) => row.wickets === highest)
    return [`${leaders.length > 1 ? 'Leading wicket-takers' : 'Leading wicket-taker'} in ${label}: ${leaders.map((row) => `${row.name} (${row.team}) with ${plural(row.wickets, 'wicket')}`).join(', ')}.`]
  }

  if (asksTarget) {
    const targets = selectedInnings.filter((innings) => innings.target !== null)
    if (targets.length) return unique(targets.map((innings) => `${innings.battingTeam.name}'s target in ${label} is ${innings.target} runs.`))
    const setByTeam = team && facts.innings.find((innings) => innings.bowlingTeam.id === team.id && innings.target !== null)
    return setByTeam
      ? [`${team.name} set a target of ${setByTeam.target} runs in ${label}.`]
      : ['No target is stored for that innings.']
  }

  if (/\b(?:result|winner|won|tied|tie)\b/i.test(question)) {
    return [facts.result
      ? `Result for ${label}: ${facts.result}.`
      : `${label[0].toUpperCase()}${label.slice(1)} has no completed result in the stored data.`]
  }

  if (/\b(?:boundary|boundaries|four|fours|six|sixes|4s|6s)\b/i.test(question)) {
    if (player) {
      const rows = selectedInnings.flatMap((innings) => innings.batting).filter((batter) => batter.id === player.id)
      if (!rows.length) return [UNAVAILABLE]
      const fours = rows.reduce((total, row) => total + row.fours, 0)
      const sixes = rows.reduce((total, row) => total + row.sixes, 0)
      return unique([`${player.name} hit ${plural(fours, 'four')} and ${plural(sixes, 'six')} in ${label}.`])
    }
    if (!selectedInnings.length) return [UNAVAILABLE]
    return unique(selectedInnings.map((innings) => `${innings.battingTeam.name} hit ${plural(innings.boundaries.fours, 'four')} and ${plural(innings.boundaries.sixes, 'six')} in ${label}.`))
  }

  if (asksBowlingFigures && !/\b(?:wickets?|dismissals?|out)\b/i.test(question)) {
    const rows = selectedInnings.flatMap((innings) => innings.bowling
      .filter((bowler) => bowler.legalBalls > 0 || bowler.runsConceded > 0 || bowler.wickets > 0)
      .filter((bowler) => !player || bowler.id === player.id)
      .map((bowler) => ({ ...bowler, team: innings.bowlingTeam.name })))
    if (!rows.length) return [UNAVAILABLE]
    return [rows.map((bowler) => `${bowler.name} (${bowler.team}): O ${bowler.overs}, R ${bowler.runsConceded}, W ${bowler.wickets}, ECO ${bowler.economy.toFixed(2)}.`).join(' ')]
  }

  if (/\b(?:wickets?|dismissals?|out)\b/i.test(question)) {
    if (player) {
      const isBowlingQuestion = /\b(?:bowler|bowling|take|taken|took|taken by|wickets? taken)\b/i.test(question)
      const rows = selectedInnings.map((innings) => ({ innings, row: (isBowlingQuestion ? innings.bowling : innings.batting).find((item) => item.id === player.id) })).filter((item) => item.row)
      if (!rows.length) return [UNAVAILABLE]
      return unique(rows.map(({ innings, row }) => `${player.name} has ${plural(isBowlingQuestion ? row.wickets : row.dismissals, 'wicket')} recorded in ${innings.battingTeam.name}'s innings in ${label}.`))
    }
    return selectedInnings.length
      ? unique(selectedInnings.map((innings) => asksWicketsTaken
        ? `${innings.bowlingTeam.name} took ${plural(innings.wickets, 'wicket')} in ${label}.`
        : `${innings.battingTeam.name} lost ${plural(innings.wickets, 'wicket')} in ${label}.`))
      : [UNAVAILABLE]
  }

  if (/\b(?:run rate|scoring rate|crr|rrr)\b/i.test(question)) {
    if (/\b(?:required|rrr|needed)\b/i.test(question)) {
      const chase = selectedInnings.find((innings) => innings.target !== null)
      if (!chase || chase.status === 'completed' || chase.legalBalls >= MAX_INNINGS_LEGAL_BALLS) return [UNAVAILABLE]
      const remainingRuns = Math.max(0, chase.target - chase.runs)
      const remainingBalls = MAX_INNINGS_LEGAL_BALLS - chase.legalBalls
      const requiredRate = Number(((remainingRuns * 6) / remainingBalls).toFixed(2))
      return [`${chase.battingTeam.name} need ${requiredRate.toFixed(2)} runs per over to reach the target of ${chase.target} in ${label}.`]
    }
    return selectedInnings.length
      ? unique(selectedInnings.map((innings) => `${innings.battingTeam.name}'s run rate in ${label} is ${innings.runRate.toFixed(2)} after ${innings.overs} overs.`))
      : [UNAVAILABLE]
  }

  if (/\b(?:overs?|legal balls?)\b/i.test(question)) {
    return selectedInnings.length
      ? unique(selectedInnings.map((innings) => `${innings.battingTeam.name} has faced ${innings.overs} overs (${innings.legalBalls} legal balls) in ${label}.`))
      : [UNAVAILABLE]
  }

  if (/\b(?:score|scored|runs?|total)\b/i.test(question)) {
    if (player) {
      const rows = selectedInnings.flatMap((innings) => innings.batting).filter((batter) => batter.id === player.id)
      const runs = rows.reduce((total, row) => total + row.runs, 0)
      return rows.length ? [`${player.name} has scored ${plural(runs, 'run')} in ${label}.`] : [UNAVAILABLE]
    }
    const relevant = selectedInnings.length ? selectedInnings : facts.innings
    if (!relevant.length) return [UNAVAILABLE]
    return unique(relevant.map((innings) => `${innings.battingTeam.name}: ${innings.runs}/${innings.wickets} after ${innings.overs} overs; run rate ${innings.runRate.toFixed(2)}.`))
  }

  return null
}

function promptInjectionAnswer(question) {
  if (isPromptInjection(question)) return 'I can only answer from stored cricket match data.'
  if (isPredictionOrUnstoredDetail(question)) return UNAVAILABLE
  return null
}

function parseAiAnswer(result, options) {
  if (!result?.ok || typeof result.text !== 'string') return null
  try {
    const parsed = JSON.parse(result.text)
    return Object.keys(parsed).length === 1 && typeof parsed.answer === 'string' &&
      parsed.answer.length <= MAX_ANSWER_LENGTH && options.includes(parsed.answer)
      ? parsed.answer
      : null
  } catch {
    return null
  }
}

function intentCategory(question) {
  if (/\b(?:most|leading|top|highest)\b.{0,40}\b(?:wickets?|wicket[- ]taker)\b/i.test(question)) return 'leading_wicket_taker'
  if (/\b(?:top scorer|top scoring|highest scorer|most runs|scored the most)\b/i.test(question)) return 'top_scorer'
  if (/\b(?:target|chase)\b/i.test(question)) return 'target'
  if (/\b(?:result|winner|won|tied|tie)\b/i.test(question)) return 'result'
  if (/\b(?:boundary|boundaries|four|fours|six|sixes|4s|6s)\b/i.test(question)) return 'boundaries'
  if (/\b(?:bowling figures|bowling|bowler|economy)\b/i.test(question)) return 'bowling_figures'
  if (/\b(?:wickets?|dismissals?|out)\b/i.test(question)) return 'wickets'
  if (/\b(?:run rate|scoring rate|crr|rrr)\b/i.test(question)) return 'run_rate'
  if (/\b(?:overs?|legal balls?)\b/i.test(question)) return 'overs'
  return 'score'
}

async function generateVerifiedAnswer(options, category, ai, env) {
  const fallback = options.join(' ')
  const prompt = JSON.stringify({
    task: 'Select exactly one answer option that directly answers the intent. Return JSON only as {"answer":"..."}. Copy the selected option exactly. Never add, remove, or change a fact.',
    category,
    answerOptions: options,
  })
  const request = {
    system: 'You answer cricket statistics questions only from verified answer options. Do not invent or rewrite facts.',
    prompt,
    maxTokens: Math.min(2_048, Math.max(180, Math.ceil(Math.max(...options.map((value) => value.length)) / 2))),
    temperature: 0,
    reasoningEffort: 'low',
    priority: 'interactive',
  }
  const providers = [
    { provider: 'groq', model: env.AI_COMMENTARY_GROQ_MODEL || 'openai/gpt-oss-20b' },
    ...(env.OPENROUTER_API_KEY ? [{ provider: 'openrouter', model: env.AI_COMMENTARY_OPENROUTER_MODEL || 'openrouter/free' }] : []),
  ]
  for (const selected of providers) {
    let result
    try {
      result = await ai.generateText({ ...request, ...selected })
    } catch {
      result = null
    }
    const answer = parseAiAnswer(result, options)
    if (answer) return answer
  }
  return fallback
}

function cacheKey(matchId, row, cycle, question) {
  return JSON.stringify([matchId, row.currentCycle, row.lastSeq, row.status, cycle, question.toLocaleLowerCase()])
}

export function createAskMatchService({ prismaProvider, ai = aiCoordinator, env = process.env, now = Date.now } = {}) {
  if (typeof prismaProvider !== 'function') throw new TypeError('prismaProvider is required')
  const cache = new Map()
  const inFlight = new Map()

  function cachedAnswer(key) {
    const item = cache.get(key)
    if (!item || item.expiresAt <= now()) {
      cache.delete(key)
      return null
    }
    cache.delete(key)
    cache.set(key, item)
    return item.answer
  }

  function storeAnswer(key, answer) {
    cache.delete(key)
    cache.set(key, { answer, expiresAt: now() + ANSWER_CACHE_TTL_MS })
    while (cache.size > ANSWER_CACHE_CAPACITY) cache.delete(cache.keys().next().value)
  }

  return async function askMatch(matchId, question, { requestId = null } = {}) {
    const normalizedQuestion = typeof question === 'string' ? question.trim() : ''
    if (!normalizedQuestion || normalizedQuestion.length > MAX_QUESTION_LENGTH) {
      return { status: 400, answer: null }
    }
    const reference = cycleReference(normalizedQuestion)

    const rows = await measureDatabaseOperation(() => prismaProvider().$queryRaw`
      SELECT m."id", m."currentCycle", m."lastSeq", m."status",
             jsonb_build_object('id', team_a."id", 'name', team_a."name", 'code', team_a."code") AS "teamA",
             jsonb_build_object('id', team_b."id", 'name', team_b."name", 'code', team_b."code") AS "teamB",
             COALESCE(jsonb_agg(jsonb_build_object(
               'number', i."number", 'status', i."status", 'battingTeam',
                 jsonb_build_object('id', batting."id", 'name', batting."name", 'code', batting."code"),
               'bowlingTeam', jsonb_build_object('id', bowling."id", 'name', bowling."name", 'code', bowling."code"),
               'runs', i."runs", 'wickets', i."wickets", 'legalBalls', i."legalBalls", 'target', i."target", 'result', i."result",
               'balls', COALESCE((
                 SELECT jsonb_agg(jsonb_build_object(
                   'seq', ball."seq", 'overNumber', ball."overNumber", 'ballNumber', ball."ballNumber",
                   'striker', jsonb_build_object('id', striker."id", 'name', striker."name"),
                   'bowler', jsonb_build_object('id', bowler_player."id", 'name', bowler_player."name"),
                   'batRuns', ball."batRuns", 'extras', ball."extras", 'extraType', ball."extraType",
                   'isLegal', ball."isLegal", 'isWicket', ball."isWicket",
                   'inningsRuns', ball."inningsRuns", 'inningsWickets', ball."inningsWickets"
                 ) ORDER BY ball."seq")
                 FROM "Ball" AS ball
                 JOIN "Player" AS striker ON striker."id" = ball."strikerId"
                 JOIN "Player" AS bowler_player ON bowler_player."id" = ball."bowlerId"
                 WHERE ball."inningsId" = i."id"
               ), '[]'::jsonb)
             ) ORDER BY i."number") FILTER (WHERE i."id" IS NOT NULL), '[]'::jsonb) AS "innings"
      FROM "Match" AS m
      JOIN "Team" AS team_a ON team_a."id" = m."teamAId"
      JOIN "Team" AS team_b ON team_b."id" = m."teamBId"
      LEFT JOIN "Innings" AS i ON i."matchId" = m."id" AND i."cycle" = COALESCE(${reference.cycle}, m."currentCycle")
      LEFT JOIN "Team" AS batting ON batting."id" = i."battingTeamId"
      LEFT JOIN "Team" AS bowling ON bowling."id" = CASE WHEN i."battingTeamId" = m."teamAId" THEN m."teamBId" ELSE m."teamAId" END
      WHERE m."id" = ${matchId}
      GROUP BY m."id", team_a."id", team_b."id"
    `, { operation: 'http.matches.ask', requestId, matchId, step: 'single_persisted_cycle_facts_query' })
    if (!rows.length) return { status: 404, answer: null }
    const refusal = promptInjectionAnswer(normalizedQuestion)
    if (refusal) return { status: 200, answer: refusal }
    if (reference.invalid) return { status: 200, answer: UNAVAILABLE }

    const row = rows[0]
    const cycle = reference.cycle ?? row.currentCycle
    const facts = buildCycleFacts(row, cycle)
    const options = answerOptions(normalizedQuestion, facts)
    if (!options) return { status: 200, answer: DEFAULT_REFUSAL }
    const dataUnavailable = options.length === 1 && (options[0] === UNAVAILABLE || options[0].includes('No innings data is stored'))
    if (dataUnavailable) return { status: 200, answer: options[0] }

    const answerCacheKey = cacheKey(matchId, row, cycle, normalizedQuestion)
    const cached = cachedAnswer(answerCacheKey)
    if (cached) return { status: 200, answer: cached }

    let pending = inFlight.get(answerCacheKey)
    if (!pending) {
      pending = generateVerifiedAnswer(options, intentCategory(normalizedQuestion), ai, env)
        .then((answer) => {
          storeAnswer(answerCacheKey, answer)
          return answer
        })
        .finally(() => inFlight.delete(answerCacheKey))
      inFlight.set(answerCacheKey, pending)
    }
    const answer = await pending
    if (answer.length > MAX_ANSWER_LENGTH) return { status: 200, answer: UNAVAILABLE }
    return { status: 200, answer }
  }
}

export function createAskRateLimiter({ limit = 5, windowMs = 60_000, maxKeys = 2_000, now = Date.now } = {}) {
  const entries = new Map()
  return {
    consume(key) {
      const current = now()
      const normalizedKey = typeof key === 'string' && key ? key : 'unknown'
      const retained = (entries.get(normalizedKey) ?? []).filter((timestamp) => current - timestamp < windowMs)
      if (retained.length >= limit) {
        entries.set(normalizedKey, retained)
        return { allowed: false, retryAfterMs: Math.max(1, windowMs - (current - retained[0])) }
      }
      if (!entries.has(normalizedKey) && entries.size >= maxKeys) {
        const oldestKey = entries.keys().next().value
        if (oldestKey !== undefined) entries.delete(oldestKey)
      }
      retained.push(current)
      entries.set(normalizedKey, retained)
      return { allowed: true, retryAfterMs: 0 }
    },
  }
}

export { DEFAULT_REFUSAL, MAX_QUESTION_LENGTH, UNAVAILABLE, answerOptions, isPromptInjection }
