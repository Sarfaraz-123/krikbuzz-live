import { logDiagnostic, safeErrorCategory } from '../diagnostics.js'
import { getPrismaClient } from '../db/client.js'
import { logSafeError } from '../logging.js'
import { waitForRecoverySlot } from './recoveryPriority.js'
import { aiCoordinator } from './aiCoordinator.js'
import { publishMatchEvent } from './ballBus.js'

const DEFAULT_RECOVERY_PAGE_SIZE = 12
const MAX_RECOVERY_PAGE_SIZE = 100
const QUEUE_CAPACITY = 48
const RECOVERY_RETRY_MS = 15_000

function pageSizeFrom(env) {
  const value = Number.parseInt(env.AI_INNINGS_SUMMARY_RECOVERY_PAGE_SIZE, 10)
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, MAX_RECOVERY_PAGE_SIZE) : DEFAULT_RECOVERY_PAGE_SIZE
}

function overs(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`
}

function rate(runs, legalBalls) {
  return legalBalls > 0 ? Number(((runs * 6) / legalBalls).toFixed(2)) : 0
}

export function buildInningsSummaryFacts(innings) {
  if (!innings || innings.status !== 'completed' || !Number.isSafeInteger(innings.runs) || !Array.isArray(innings.balls)) return null
  const batters = new Map()
  const bowlers = new Map()
  const batterTotals = new Map()
  const milestones = []
  let fours = 0
  let sixes = 0
  let extras = 0

  for (const ball of innings.balls) {
    if (ball.striker?.id && typeof ball.striker.name === 'string') {
      const row = batters.get(ball.striker.id) ?? { id: ball.striker.id, name: ball.striker.name, runs: 0, fours: 0, sixes: 0 }
      const previousRuns = batterTotals.get(ball.striker.id) ?? 0
      row.runs += ball.batRuns
      batterTotals.set(ball.striker.id, row.runs)
      for (const mark of [50, 100]) {
        if (previousRuns < mark && row.runs >= mark) milestones.push(`${ball.striker.name} reached ${mark} runs in the innings.`)
      }
      row.fours += Number(ball.batRuns === 4)
      row.sixes += Number(ball.batRuns === 6)
      batters.set(row.id, row)
    }
    if (ball.bowler?.id && typeof ball.bowler.name === 'string') {
      const row = bowlers.get(ball.bowler.id) ?? { id: ball.bowler.id, name: ball.bowler.name, runs: 0, wickets: 0, legalBalls: 0 }
      row.runs += ball.batRuns + ball.extras
      row.wickets += Number(ball.isWicket)
      row.legalBalls += Number(ball.isLegal)
      bowlers.set(row.id, row)
    }
    fours += Number(ball.batRuns === 4)
    sixes += Number(ball.batRuns === 6)
    extras += ball.extras
  }

  const topBatters = [...batters.values()].sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name))
  const topBatterRuns = topBatters[0]?.runs ?? 0
  const topBatterNames = topBatters.filter((batter) => batter.runs === topBatterRuns).map((batter) => batter.name)
  const bowling = [...bowlers.values()].map((bowler) => ({
    ...bowler,
    economy: rate(bowler.runs, bowler.legalBalls),
  }))
  const leadingWickets = bowling.reduce((highest, bowler) => Math.max(highest, bowler.wickets), 0)
  const topWicketTakers = bowling.filter((bowler) => bowler.wickets === leadingWickets && leadingWickets > 0)
  const economical = bowling.filter((bowler) => bowler.legalBalls > 0).sort((a, b) => a.economy - b.economy || a.runs - b.runs)
  const topEconomy = economical[0]?.economy
  const economicLeaders = economical.filter((bowler) => bowler.economy === topEconomy)
  const teamName = innings.battingTeam?.name ?? 'The batting side'
  const runRate = rate(innings.runs, innings.legalBalls)
  const candidates = [
    { id: 'score', text: `${teamName} finished on ${innings.runs}/${innings.wickets} after ${overs(innings.legalBalls)} overs, at ${runRate.toFixed(2)} runs per over.` },
    { id: 'top_batter', text: topBatterNames.length
      ? `${topBatterNames.join(' and ')} led the scoring for ${teamName} with ${topBatterRuns} ${topBatterRuns === 1 ? 'run' : 'runs'}.`
      : 'No batter has a recorded batting contribution in this innings.' },
    { id: 'bowling', text: topWicketTakers.length
      ? `${topWicketTakers.map((bowler) => bowler.name).join(' and ')} led the bowling with ${leadingWickets} ${leadingWickets === 1 ? 'wicket' : 'wickets'}.`
      : economicLeaders.length
        ? `${economicLeaders.map((bowler) => bowler.name).join(' and ')} recorded the best economy at ${topEconomy.toFixed(2)}.`
        : 'No bowling figures are recorded for this innings.' },
    { id: 'boundaries', text: `The innings included ${fours} ${fours === 1 ? 'four' : 'fours'} and ${sixes} ${sixes === 1 ? 'six' : 'sixes'} from the bat.` },
    { id: 'extras', text: `${extras} ${extras === 1 ? 'extra was' : 'extras were'} recorded in the innings.` },
  ]
  if (milestones.length) candidates.push({ id: 'milestones', text: milestones.join(' ') })
  if (innings.target !== null && innings.target !== undefined) {
    candidates.push({ id: 'target', text: `${teamName} batted against a target of ${innings.target} runs.` })
  }

  return {
    matchId: innings.matchId,
    cycle: innings.cycle,
    innings: innings.number,
    battingTeam: teamName,
    runs: innings.runs,
    wickets: innings.wickets,
    legalBalls: innings.legalBalls,
    runRate,
    topBatters: topBatters.slice(0, 3),
    topWicketTakers,
    boundaries: { fours, sixes },
    extras,
    milestones,
    candidates,
  }
}

function parseSelection(result, candidates) {
  if (!result?.ok || typeof result.text !== 'string') return null
  try {
    const parsed = JSON.parse(result.text)
    if (Object.keys(parsed).length !== 1 || !Array.isArray(parsed.highlightIds) || parsed.highlightIds.length !== 3) return null
    if (new Set(parsed.highlightIds).size !== 3 || parsed.highlightIds.some((id) => typeof id !== 'string')) return null
    const byId = new Map(candidates.map((candidate) => [candidate.id, candidate.text]))
    return parsed.highlightIds.every((id) => byId.has(id)) ? parsed.highlightIds.map((id) => byId.get(id)) : null
  } catch {
    return null
  }
}

async function generateHighlights(facts, ai, env) {
  const fallback = facts.candidates.slice(0, 3).map((candidate) => candidate.text)
  const prompt = JSON.stringify({
    task: 'Choose exactly three distinct highlight IDs that best summarize this completed innings. Return JSON only as {"highlightIds":["id1","id2","id3"]}. Do not invent or rewrite any facts.',
    candidates: facts.candidates,
  })
  let failureReason = 'provider_unavailable'
  const providers = [
    { provider: 'groq', model: env.AI_COMMENTARY_GROQ_MODEL || 'openai/gpt-oss-20b' },
    ...(env.OPENROUTER_API_KEY ? [{ provider: 'openrouter', model: env.AI_COMMENTARY_OPENROUTER_MODEL || 'openrouter/free' }] : []),
  ]
  for (const selected of providers) {
    let result
    try {
      result = await ai.generateText({
        system: 'Select only grounded cricket summary highlights from the supplied candidate list.',
        prompt,
        provider: selected.provider,
        model: selected.model,
        maxTokens: 128,
        temperature: 0,
        reasoningEffort: 'low',
        priority: 'background',
      })
    } catch {
      result = null
    }
    const highlights = parseSelection(result, facts.candidates)
    if (highlights) return { highlights, source: 'ai', fallbackReason: null }
    failureReason = result?.reason ?? 'invalid_output'
  }
  return { highlights: fallback, source: 'fallback', fallbackReason: String(failureReason).slice(0, 80) }
}

export function createInningsSummaryService({
  prismaProvider,
  ai = aiCoordinator,
  publish = publishMatchEvent,
  env = process.env,
  schedule = queueMicrotask,
  recoverySlot = waitForRecoverySlot,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof prismaProvider !== 'function') throw new TypeError('prismaProvider is required')
  const pageSize = pageSizeFrom(env)
  const pending = []
  const queuedKeys = new Set()
  const active = new Set()
  const idleWaiters = new Set()
  let recoveryPromise = null
  let recoveryTimer = null
  let recoveryMatchId = 'demo'
  let stopped = false
  const stats = { enqueued: 0, generated: 0, fallback: 0, duplicate: 0, overflow: 0 }

  function keyFor(job) { return `${job.matchId}:${job.cycle}:${job.innings}` }

  function notifyIdle() {
    if (pending.length || active.size) return
    for (const resolve of idleWaiters) resolve()
    idleWaiters.clear()
  }

  function waitForIdle() {
    if (!pending.length && !active.size) return Promise.resolve()
    return new Promise((resolve) => idleWaiters.add(resolve))
  }

  function scheduleRecovery() {
    if (stopped || recoveryTimer) return
    recoveryTimer = setTimer(() => {
      recoveryTimer = null
      if (recoveryPromise) return scheduleRecovery()
      void recover(recoveryMatchId).catch((error) => logSafeError('Innings summary recovery failed', error))
    }, RECOVERY_RETRY_MS)
    recoveryTimer?.unref?.()
  }

  async function readInnings(job) {
    return prismaProvider().innings.findUnique({
      where: { matchId_cycle_number: { matchId: job.matchId, cycle: job.cycle, number: job.innings } },
      include: {
        battingTeam: { select: { name: true } },
        balls: {
          orderBy: { seq: 'asc' },
          include: { striker: { select: { id: true, name: true } }, bowler: { select: { id: true, name: true } } },
        },
      },
    })
  }

  async function persistSummary(facts, generated) {
    const prisma = prismaProvider()
    let summary
    try {
      summary = await prisma.inningsSummary.create({
        data: {
          matchId: facts.matchId,
          cycle: facts.cycle,
          inningsNumber: facts.innings,
          inningsId: generated.inningsId,
          highlights: generated.highlights,
          source: generated.source,
          fallbackReason: generated.fallbackReason,
        },
      })
    } catch (error) {
      if (error?.code !== 'P2002') throw error
      return prisma.inningsSummary.findUnique({
        where: { matchId_cycle_inningsNumber: { matchId: facts.matchId, cycle: facts.cycle, inningsNumber: facts.innings } },
      })
    }
    const frame = {
      type: 'innings_summary',
      matchId: summary.matchId,
      cycle: summary.cycle,
      innings: summary.inningsNumber,
      highlights: summary.highlights,
      source: summary.source,
      fallbackReason: summary.fallbackReason,
      generatedAt: summary.generatedAt.toISOString(),
    }
    try { publish(frame) } catch (error) { logSafeError('Innings summary broadcast failed', error) }
    return summary
  }

  async function process(job) {
    const row = await readInnings(job)
    const facts = buildInningsSummaryFacts(row)
    if (!facts) return false
    const existing = await prismaProvider().inningsSummary.findUnique({
      where: { matchId_cycle_inningsNumber: { matchId: job.matchId, cycle: job.cycle, inningsNumber: job.innings } },
    })
    if (existing) return true
    const generated = job.recovery
      ? {
          highlights: facts.candidates.slice(0, 3).map((candidate) => candidate.text),
          source: 'fallback',
          fallbackReason: 'restart_recovery',
        }
      : await generateHighlights(facts, ai, env)
    generated.inningsId = row.id
    await persistSummary(facts, generated)
    stats[generated.source === 'ai' ? 'generated' : 'fallback'] += 1
    return true
  }

  function pump() {
    while (!stopped && active.size < 1 && pending.length) {
      const job = pending.shift()
      const key = keyFor(job)
      const task = process(job).catch((error) => {
        logDiagnostic({
          event: 'innings_summary.failed', matchId: job.matchId, cycle: job.cycle, innings: job.innings,
          prismaCode: typeof error?.code === 'string' ? error.code : null,
          errorCategory: safeErrorCategory(error) ?? 'summary_error',
        })
        scheduleRecovery()
      }).finally(() => {
        active.delete(task)
        queuedKeys.delete(key)
        pump()
        notifyIdle()
      })
      active.add(task)
    }
    notifyIdle()
  }

  function enqueue(job, { recovery = false } = {}) {
    if (!job || typeof job.matchId !== 'string' || !job.matchId ||
      !Number.isSafeInteger(job.cycle) || job.cycle < 1 || !Number.isSafeInteger(job.innings) || job.innings < 1) return false
    const key = keyFor(job)
    if (queuedKeys.has(key)) {
      stats.duplicate += 1
      return false
    }
    if (pending.length + active.size >= QUEUE_CAPACITY) {
      stats.overflow += 1
      scheduleRecovery()
      return false
    }
    queuedKeys.add(key)
    const firstRecovery = pending.findIndex((item) => item.recovery)
    if (!recovery && firstRecovery >= 0) pending.splice(firstRecovery, 0, { ...job, recovery })
    else pending.push({ ...job, recovery })
    stats.enqueued += 1
    schedule(pump)
    return true
  }

  async function recover(matchId = 'demo') {
    if (stopped) return 0
    if (recoveryPromise) return recoveryPromise
    recoveryPromise = (async () => {
      const prisma = prismaProvider()
      const latest = await prisma.innings.findMany({
        where: { matchId, status: 'completed' }, orderBy: { id: 'desc' }, take: 1, select: { id: true },
      })
      const highWaterId = latest[0]?.id ?? 0
      let cursor = 0
      let recovered = 0
      while (!stopped && cursor < highWaterId) {
        const rows = await prisma.innings.findMany({
          where: { matchId, status: 'completed', summary: { is: null }, id: { gt: cursor, lte: highWaterId } },
          orderBy: { id: 'asc' }, take: Math.min(pageSize, QUEUE_CAPACITY),
          select: { id: true, matchId: true, cycle: true, number: true },
        })
        if (!rows.length) break
        cursor = rows.at(-1).id
        for (const row of rows) {
          if (!await recoverySlot(() => stopped)) break
          if (enqueue({ matchId: row.matchId, cycle: row.cycle, innings: row.number }, { recovery: true })) recovered++
          await waitForIdle()
        }
        if (rows.length < Math.min(pageSize, QUEUE_CAPACITY)) break
      }
      logDiagnostic({ event: 'innings_summary.recovery_complete', matchId, recovered, highWaterId })
      return recovered
    })().catch((error) => {
      logDiagnostic({
        event: 'innings_summary.recovery_failed', matchId,
        prismaCode: typeof error?.code === 'string' ? error.code : null,
        errorCategory: safeErrorCategory(error) ?? 'database_error',
      })
      scheduleRecovery()
      throw error
    }).finally(() => { recoveryPromise = null })
    return recoveryPromise
  }

  async function start(matchId = 'demo') {
    if (stopped) throw new Error('Innings summary service has been stopped')
    recoveryMatchId = matchId
    void recover(matchId).catch((error) => logSafeError('Initial innings summary recovery failed', error))
    return 0
  }

  async function stop() {
    stopped = true
    // Unstarted jobs remain discoverable in the database after a restart.
    pending.length = 0
    notifyIdle()
    if (recoveryTimer) clearTimer(recoveryTimer)
    recoveryTimer = null
    if (recoveryPromise) await Promise.allSettled([recoveryPromise])
    while (pending.length || active.size) {
      if (active.size) await Promise.allSettled(active)
      else break
    }
  }

  return { start, stop, enqueue, recover, waitForIdle, getStats: () => ({ ...stats, queued: pending.length, active: active.size, capacity: QUEUE_CAPACITY }) }
}

export const inningsSummaryService = createInningsSummaryService({ prismaProvider: getPrismaClient })

export function enqueueInningsSummary(job) {
  return inningsSummaryService.enqueue(job)
}
