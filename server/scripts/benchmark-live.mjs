import 'dotenv/config'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import { getPrismaClient, openDatabaseProbe } from '../src/db/client.js'
import { flushDiagnosticLog, logDiagnostic, monotonicNs, readPoolStats } from '../src/diagnostics.js'
import { startServer } from '../src/server.js'
import { readMatchInterval, startSimulator, stopSimulator } from '../src/simulator/runner.js'
import { commentaryPersistence } from '../src/services/commentaryPersistence.js'
import { commentaryQueue } from '../src/services/commentaryQueue.js'
import { inningsSummaryService } from '../src/services/inningsSummary.js'
import { logSafeError } from '../src/logging.js'

const [mode = 'normal', seconds = '600', clients = '50'] = process.argv.slice(2)
const duration = Number(seconds) * 1000
const count = Number(clients)
if (!['simulator', 'recovery', 'normal', 'mixed'].includes(mode) ||
    !Number.isSafeInteger(duration) || duration < 10_000 ||
    !Number.isInteger(count) || count < 1 || count > 50) {
  throw new Error('Expected simulator|recovery|normal|mixed, duration in seconds (>=10), and client count (1-50)')
}
const path = `logs/benchmark-${mode}-${Date.now()}`
process.env.DIAGNOSTICS_ENABLED = 'true'
process.env.DIAGNOSTICS_LOG_FILE = path + '.jsonl'

const round = (x) => Number(x.toFixed(2))
const elapsed = (end, start) => Number(BigInt(end) - BigInt(start)) / 1e6
function distribution(values, threshold) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!v.length) return { n: 0 }
  return {
    n: v.length, min: round(v[0]), avg: round(v.reduce((sum, x) => sum + x, 0) / v.length),
    p95: round(v[Math.ceil(v.length * 0.95) - 1]), max: round(v.at(-1)),
    ...(threshold ? { threshold, violations: v.filter((x) => x > threshold).length } : {}),
  }
}

const observers = []
function observe(port, since) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=${since}`)
    const observer = { socket, receipts: [], errors: 0, synced: false }
    if (mode === 'mixed') observer.controls = { chats: [], points: [], commentary: [], summaries: [] }
    observers.push(observer)
    const timer = setTimeout(() => reject(new Error('Synchronization failed')), 30_000)
    socket.on('error', (error) => { observer.errors++; reject(error) })
    socket.on('close', () => {
      clearTimeout(timer)
      if (!observer.synced) reject(new Error('Disconnected during synchronization'))
      if (!observer.finished) observer.errors++
    })
    socket.on('message', (raw) => {
      const ns = monotonicNs()
      const event = JSON.parse(raw)
      if (observer.controls) {
        const controls = observer.controls
        if (event.type === 'chat_message') controls.chats.push(event.message.moderationStatus)
        if (event.type === 'leaderboard_update') controls.points.push(event.leaderboard[0]?.points)
        if (event.type === 'commentary_update') controls.commentary.push(event.seq)
        if (event.type === 'innings_summary') controls.summaries.push([event.cycle, event.innings])
      }
      if (event.type === 'sync_complete') {
        clearTimeout(timer)
        observer.synced = true
        if (event.lastSeq !== since) reject(new Error('Another simulator is active'))
        else resolve()
      }
      if (event.type === 'ball') observer.receipts.push({ seq: event.seq, ns,
        runs: event.totalRuns, wickets: event.totalWickets, legal: event.legalBalls })
    })
  })
}

function analyze(lines, rows, since, head, samples, pool, started, ended) {
  const events = (name) => lines.filter((e) => e.event === name)
  const deliveries = events('simulator.commit_acknowledged')
  const commits = new Map(deliveries.map((r) => [r.seq, r]))
  const firstAttempts = new Map()
  for (const attempt of events('simulator.delivery_generated')) {
    if (!firstAttempts.has(attempt.seq)) firstAttempts.set(attempt.seq, attempt.generatedAtNs)
  }
  const timeline = new Map(rows.map((r) => [r.seq, r]))
  const live = []
  const includingRetries = []
  const receipt = []
  let mismatches = 0
  let missing = 0
  let duplicates = 0
  let outOfOrder = 0
  for (const observer of observers) {
    const seen = new Set()
    let previous = since
    for (const item of observer.receipts) {
      if (seen.has(item.seq)) duplicates++
      if (item.seq <= previous) outOfOrder++
      previous = item.seq
      seen.add(item.seq)
      const row = timeline.get(item.seq)
      if (!row || row.inningsRuns !== item.runs || row.inningsWickets !== item.wickets || row.legalBalls !== item.legal) mismatches++
      const ack = commits.get(item.seq)
      if (ack) {
        live.push(elapsed(item.ns, ack.generatedAtNs))
        includingRetries.push(elapsed(item.ns, firstAttempts.get(item.seq) ?? ack.generatedAtNs))
        receipt.push(elapsed(item.ns, ack.commitAcknowledgedAtNs))
      }
    }
    missing += rows.filter((row) => !seen.has(row.seq)).length
  }
  const tx = events('db.transaction').filter((r) => r.operation === 'simulator.delivery')
  const ops = events('db.operation').filter((r) => r.operation === 'simulator.delivery')
  const times = (records, key = 'durationMs') => distribution(records.map((r) => r[key]))
  const gaps = deliveries.slice(1).map((r, i) => ({
    seq: r.seq, ms: elapsed(r.commitAcknowledgedAtNs, deliveries[i].commitAcknowledgedAtNs),
    pause: r.cycle !== deliveries[i].cycle ? readMatchInterval() : 0,
  }))
  const cycles = gaps.filter((g) => g.pause)
  // PostgreSQL's default createdAt is the transaction start. Report this
  // second view independently of the monotonic acknowledgement intervals.
  const starts = rows.slice(1).map((row, i) => ({ seq: row.seq, ms: row.createdAt - rows[i].createdAt,
    pause: row.cycle !== rows[i].cycle ? readMatchInterval() : 0 }))
  const checkouts = events('db.checkout').filter((e) => e.operation === 'simulator.delivery')
  const retries = events('simulator.retry_scheduled')
  const atomic = ops.filter((r) => r.step === 'atomic_delivery')
  const problems = events('db.transaction').filter((e) => e.failurePhase)
    .concat(atomic.filter((e) => !e.success).map((e) => ({ ...e, failurePhase: 'atomic_statement_or_commit' })))
  const failures = problems.map(({ failurePhase, prismaCode, databaseCode, errorCategory, durationMs }) =>
    ({ failurePhase, prismaCode, databaseCode, errorCategory, durationMs }))
  return {
    mode, durationMs: round(elapsed(ended, started)), clients: count, since, head: head.lastSeq,
    firstCommitMs: deliveries.length ? round(elapsed(deliveries[0].commitAcknowledgedAtNs, started)) : null,
    tailMs: deliveries.length ? round(elapsed(ended, deliveries.at(-1).commitAcknowledgedAtNs)) : null,
    persisted: rows.length, acknowledged: deliveries.length, receipts: live.length,
    sequenceErrors: rows.filter((row, i) => row.seq !== since + i + 1 || deliveries[i]?.seq !== row.seq).length,
    missing, duplicates, outOfOrder, mismatches, socketErrors: observers.reduce((n, o) => n + o.errors, 0),
    activeMs: distribution(gaps.filter((g) => !g.pause).map((g) => g.ms), 3000),
    persistedStartMs: distribution(starts.filter((g) => !g.pause).map((g) => g.ms), 3000),
    startViolations: starts.filter((g) => g.ms - g.pause > 3000),
    allIntervalsMs: distribution(gaps.map((g) => g.ms), 3000),
    overOneSecondSequences: deliveries.filter((e) =>
      observers.some((client) => client.receipts.some((item) =>
        item.seq === e.seq && elapsed(item.ns, e.generatedAtNs) > 1000))).map((e) => e.seq),
    cycles, unexpected: gaps.filter((g) => g.ms - g.pause > 3000),
    generationToCommitMs: distribution(deliveries.map((e) => elapsed(e.commitAcknowledgedAtNs, e.generatedAtNs)), 1000),
    commitToReceiptMs: distribution(receipt, 1000), totalMs: distribution(live, 1000),
    firstAttemptToReceiptMs: distribution(includingRetries, 1000),
    failures, unsuccessfulTicks: events('simulator.tick').filter((e) => !e.success).length,
    reconciled: deliveries.filter((e) => e.reconciled).length,
    atomicIncludingCommitMs: times(atomic),
    tickThroughAckMs: times(deliveries, 'transactionDurationMs'),
    checkoutMs: times(checkouts),
    checkoutsWithWaiters: checkouts.filter((r) => r.poolAtStart?.waiting > 0).length,
    acquisitionIncludingBeginMs: times(tx, 'acquisitionMs'),
    lockReadMs: times(ops.filter((r) => r.step === 'match_lock_and_read')),
    lockServerMs: times(events('simulator.lock').filter((r) => r.operation === 'simulator.delivery'), 'serverMs'),
    writeMs: times(ops.filter((r) => r.step === 'delivery_write')),
    writeServerMs: times(events('simulator.write'), 'serverMs'),
    executionMs: times(tx, 'executionMs'), commitMs: times(tx, 'commitAcknowledgementMs'), transactionMs: times(tx),
    cycleInitMs: times(events('simulator.cycle_initialized'), 'cycleInitializationMs'),
    roundTripMs: times(samples), probeErrors: samples.filter((s) => s.error).length,
    blockedSamples: samples.filter((s) => s.blocked).length, pool,
    scheduledRetryMs: times(retries, 'retryDelayMs'), actualRetryMs: times(events('simulator.retry_started'), 'retryElapsedMs'),
    recovery: events('commentary.recovery_scan'), recoveredSummaries: events('innings_summary.recovery_complete'),
    commentaryWrites: times(events('commentary.persisted'), 'persistenceDurationMs'),
    commentary: commentaryQueue.getStats(), summaries: inningsSummaryService.getStats(),
  }
}

async function benchmark() {
  const mixed = mode === 'mixed' ? await import('./day5-workload.mjs') : null
  mixed?.assertFixture()
  const live = mode === 'normal' || mixed !== null
  const noop = async () => {}
  const disabled = { start: noop, stop: noop }
  const db = getPrismaClient()
  const readHead = () => db.match.findUniqueOrThrow({ where: { id: 'demo' }, select: { lastSeq: true, status: true } })
  // Connect the observers first. There is only one scheduler and one real
  // HTTP/WebSocket server, with control overrides scoped to this process.
  const app = await startServer({
    host: '127.0.0.1', installSignalHandlers: false, simulatorStarter: async () => false,
    commentaryPersistenceService: disabled, inningsSummaryWorker: disabled,
  })
  let probe, sampling, timer, probing, workload
  const samples = []
  const pool = { total: 0, idle: 0, waiting: 0 }
  const recovery = mode !== 'simulator'
  try {
    const { lastSeq: since } = await readHead()
    probe = await openDatabaseProbe()
    for (let i = 0; i < count; i += 5) {
      await Promise.all(Array.from({ length: Math.min(5, count - i) }, () => observe(app.server.address().port, since)))
    }
    if ((await readHead()).lastSeq !== since) throw new Error('Another simulator is active')
    workload = await mixed?.prepareWorkload(app, db)
    console.log({ mode, count, since, path })
    sampling = setInterval(() => {
      const stats = readPoolStats()
      for (const key of Object.keys(pool)) pool[key] = Math.max(pool[key], stats[key])
    }, 100)
    async function sampleDatabase() {
      try {
        probe ??= await openDatabaseProbe()
        const sample = await probe.sample()
        samples.push(sample)
        logDiagnostic({ event: 'db.probe', ...sample })
      } catch (error) {
        samples.push({ error: true })
        logSafeError('Benchmark database sample failed', error)
        // A broken session cannot produce new RTT samples. Connect again on
        // the next scheduled probe, outside the measured round trip.
        await probe?.close().catch((failure) => logSafeError('Probe close failed', failure))
        probe = null
      }
    }
    timer = setInterval(() => {
      if (!probing) probing = sampleDatabase().finally(() => { probing = null })
    }, 3000)
    if (recovery) {
      await commentaryPersistence.start()
      await inningsSummaryService.start()
    }
    const started = monotonicNs()
    const options = live ? { deliveryPicker: mixed?.deliveryPicker } : { enqueueCommentary: noop, enqueueSummary: noop }
    if (!await startSimulator('demo', options)) throw new Error('Simulator already started')
    await wait(Math.max(0, duration - elapsed(monotonicNs(), started)))
    await stopSimulator()
    const ended = monotonicNs()
    clearInterval(timer)
    clearInterval(sampling)
    await probing
    const head = await readHead()
    const rows = await db.ball.findMany({
      where: { matchId: 'demo', seq: { gt: since, lte: head.lastSeq } }, orderBy: { seq: 'asc' },
      select: { seq: true, cycle: true, createdAt: true, inningsRuns: true, inningsWickets: true, legalBalls: true },
    })
    workload?.stop()
    if (live) {
      await commentaryQueue.flush()
      await commentaryPersistence.waitForIdle()
      await inningsSummaryService.waitForIdle()
    }
    // Check a reconnect from a deliberately older cursor, separately from
    // the continuous observers and their live latency measurements.
    const replaySince = Math.max(since, head.lastSeq - 10)
    const replay = []
    await new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws?matchId=demo&since=${replaySince}`)
      const timer = setTimeout(() => { socket.terminate(); reject(new Error('Replay timed out')) }, 15_000)
      socket.on('message', (raw) => {
        const frame = JSON.parse(raw)
        if (frame.type === 'ball') replay.push(frame.seq)
        if (frame.type === 'sync_complete') {
          clearTimeout(timer)
          socket.close()
          if (frame.lastSeq !== head.lastSeq) reject(new Error('Replay head mismatch'))
          else resolve()
        }
      })
      socket.on('error', reject)
      socket.on('close', () => { clearTimeout(timer); reject(new Error('Replay interrupted')) })
    })
    await flushDiagnosticLog()
    const lines = (await readFile(path + '.jsonl', 'utf8')).trim().split('\n').map(JSON.parse)
    const result = analyze(lines, rows, since, head, samples, pool, started, ended)
    result.replay = { count: replay.length, ordered: replay.length === head.lastSeq - replaySince &&
      replay.every((seq, i) => seq === replaySince + i + 1) }
    if (workload) {
      result.mixed = await workload.finish(head.lastSeq, observers)
      if (result.commentaryWrites.n !== rows.length) throw new Error('Incomplete commentary write timing samples')
    }
    await writeFile(path + '.json', JSON.stringify(result, null, 2))
    console.log(JSON.stringify(result))
    if (!result.replay.ordered || !rows.length || head.lastSeq - since !== rows.length || result.acknowledged !== rows.length ||
        result.receipts !== rows.length * count || result.sequenceErrors || result.missing || result.duplicates ||
        result.mismatches || result.outOfOrder || result.socketErrors || result.unexpected.length || result.failures.length ||
        result.unsuccessfulTicks || result.startViolations.length || result.firstAttemptToReceiptMs.violations ||
        (head.status === 'live' && result.tailMs > 3000)) process.exitCode = 1
  } finally {
    workload?.stop()
    clearInterval(timer)
    clearInterval(sampling)
    await stopSimulator()
    await probing
    await probe?.close()
    for (const observer of observers) {
      observer.finished = true
      observer.socket.close()
    }
    if (recovery) {
      await inningsSummaryService.stop()
      await commentaryPersistence.stop()
    }
    await app.shutdown()
    await flushDiagnosticLog()
    if (workload) {
      global.gc?.()
      const clients = app.websocketHub.getClientCount('demo')
      const resources = process.getActiveResourcesInfo()
      const timers = resources.filter((name) => name === 'Timeout').length
      const { heapUsed, rss } = process.memoryUsage()
      console.log('After shutdown', { clients, timers, heapMiB: Math.round(heapUsed / 1048576), rssMiB: Math.round(rss / 1048576) })
      if (clients || timers) process.exitCode = 1
    }
  }
}

benchmark().catch((error) => {
  logSafeError('Benchmark failed', error)
  if (mode === 'mixed') {
    const location = error.stack?.match(/(?:day5-workload|benchmark-live)\.mjs:\d+:\d+/)?.[0]
    if (location) console.error('Verification location', location)
  }
  process.exitCode = 1
})
