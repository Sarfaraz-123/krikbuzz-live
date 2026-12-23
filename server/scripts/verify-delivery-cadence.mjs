import { performance } from 'node:perf_hooks'
import WebSocket from 'ws'

const baseHttp = (process.env.LOAD_TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '')
const baseWs = process.env.LOAD_TEST_WS_URL || baseHttp.replace(/^http/, 'ws')
const matchId = process.env.CADENCE_MATCH_ID || 'demo'
const target = Number(process.env.CADENCE_EVENTS || 24)
const timeoutMs = Number(process.env.CADENCE_TIMEOUT_MS || 180_000)
if (!Number.isSafeInteger(target) || target < 2 || target > 1_000) throw new RangeError('CADENCE_EVENTS must be between 2 and 1000')
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 5_000) throw new RangeError('CADENCE_TIMEOUT_MS must be at least 5000')

const snapshotResponse = await fetch(`${baseHttp}/api/matches/${encodeURIComponent(matchId)}`, { signal: AbortSignal.timeout(10_000) })
if (!snapshotResponse.ok) throw new Error(`Read-only match preflight failed with HTTP ${snapshotResponse.status}`)
const snapshot = await snapshotResponse.json()
if (!Number.isSafeInteger(snapshot.lastSeq) || snapshot.id !== matchId) throw new Error('Match preflight returned an invalid delivery cursor')

const socket = new WebSocket(`${baseWs}/ws?matchId=${encodeURIComponent(matchId)}&since=${snapshot.lastSeq}`)
const points = []
let cursor = snapshot.lastSeq
let synced = false
let syncHead = null
let resolveRun
let rejectRun
const finished = new Promise((resolve, reject) => { resolveRun = resolve; rejectRun = reject })
const startedAt = performance.now()
const timeout = setTimeout(() => rejectRun(new Error(`Timed out after receiving ${points.length}/${target} new persisted deliveries`)), timeoutMs)

socket.on('message', (raw) => {
  let frame
  try { frame = JSON.parse(raw.toString()) } catch { rejectRun(new Error('WebSocket returned invalid JSON')); return }
  if (frame.type === 'error') {
    rejectRun(new Error(`WebSocket rejected cadence verification (${frame.code})`))
    return
  }
  if (frame.type === 'subscribed') return
  if (frame.type === 'sync_complete') {
    cursor = frame.lastSeq
    syncHead = frame.lastSeq
    synced = true
    return
  }
  if (frame.type !== 'ball' || !synced || frame.seq <= syncHead) return
  if (frame.matchId !== matchId || frame.seq !== cursor + 1) {
    rejectRun(new Error(`Delivery ordering failed: expected ${cursor + 1}, received ${frame.seq}`))
    return
  }
  cursor = frame.seq
  points.push({ seq: frame.seq, cycle: frame.cycle, innings: frame.innings, receivedAtNs: process.hrtime.bigint() })
  if (points.length === target) resolveRun()
})
socket.on('error', (error) => rejectRun(new Error(`WebSocket transport failed (${error.name})`)))
socket.on('close', (code) => {
  if (points.length < target) rejectRun(new Error(`WebSocket closed before the sample completed (${code})`))
})

try {
  await finished
} finally {
  clearTimeout(timeout)
  if (socket.readyState < WebSocket.CLOSING) socket.close(1000, 'cadence verification complete')
  await new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) return resolve()
    const forceClose = setTimeout(() => { socket.terminate(); resolve() }, 1_000)
    socket.once('close', () => { clearTimeout(forceClose); resolve() })
  })
}

const intervals = []
const byPhase = { active_play: [], innings_transition: [], cycle_transition: [] }
let inningsTransitions = 0
let cycleTransitions = 0
for (let index = 1; index < points.length; index += 1) {
  const previous = points[index - 1]
  const current = points[index]
  const gapMs = Number(current.receivedAtNs - previous.receivedAtNs) / 1e6
  const phase = previous.cycle !== current.cycle ? 'cycle_transition'
    : previous.innings !== current.innings ? 'innings_transition' : 'active_play'
  intervals.push(gapMs)
  byPhase[phase].push(gapMs)
  if (phase === 'innings_transition') inningsTransitions += 1
  if (phase === 'cycle_transition') cycleTransitions += 1
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const percentile = (fraction) => sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? 0
  return {
    samples: values.length,
    averageMs: Number((values.reduce((sum, value) => sum + value, 0) / Math.max(values.length, 1)).toFixed(2)),
    p95Ms: Number(percentile(0.95).toFixed(2)),
    maxMs: Number((sorted.at(-1) ?? 0).toFixed(2)),
    over3000Ms: values.filter((value) => value > 3_000).length,
  }
}

console.log(JSON.stringify({
  matchId,
  targetNewDeliveries: target,
  receivedNewDeliveries: points.length,
  firstSeq: points[0]?.seq ?? null,
  lastSeq: points.at(-1)?.seq ?? null,
  sampleDurationMs: Number((performance.now() - startedAt).toFixed(2)),
  timingMethod: 'same-host monotonic WebSocket receipt times; events are sent only after their database transactions commit; includes local broadcast/transport delay',
  cadence: summarize(intervals),
  transitions: { innings: inningsTransitions, cycles: cycleTransitions },
  byPhase: Object.fromEntries(Object.entries(byPhase).map(([phase, values]) => [phase, summarize(values)])),
  observed: points.map(({ seq, cycle, innings }) => ({ seq, cycle, innings })),
}, null, 2))
