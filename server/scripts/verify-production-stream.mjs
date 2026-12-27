// GET + WebSocket observation only. No app startup, simulator or diagnostics.
import WebSocket from 'ws'
import { setTimeout as sleep } from 'node:timers/promises'
import { getPrismaClient, disconnectPrisma } from '../src/db/client.js'

const base = new URL(process.env.LOAD_TEST_BASE_URL)
const origin = new URL(process.env.WS_LOAD_ORIGIN)
if ([base, origin].some(url => url.protocol !== 'https:' || url.href !== url.origin + '/')) throw Error('Use bare HTTPS origins')
const clients = 50
const count = 30
const now = () => performance.timeOrigin + performance.now()
const sockets = new Set()
let fatal = ''
let phase = 'preflight'
let healthAt = 0
const fail = reason => { fatal ||= reason }
const round = value => Math.round(value * 100) / 100
async function read(path, ms = 5000) {
  const response = await fetch(base.origin + path, {
    redirect: 'error', signal: AbortSignal.timeout(ms), headers: { Origin: origin.origin },
  })
  if (!response.ok) throw Error('HTTP check failed')
  return response.json()
}

async function waitFor(check, timeout) {
  const end = now() + timeout
  while (!check()) {
    if (fatal || now() > end) throw Error('Stopped')
    if (now() > healthAt) {
      if ((await read('/api/ready', 3000)).status !== 'ready') throw Error('Unhealthy')
      healthAt = now() + 10000
    }
    await sleep(30)
  }
  if (fatal) throw Error('Stopped')
}

function observe(since) {
  const ws = new WebSocket(base.origin.replace('https:', 'wss:') + '/ws?matchId=demo&since=' + since, {
    origin: origin.origin, handshakeTimeout: 8000,
  })
  sockets.add(ws)
  const client = { ws, since, events: [], last: since, head: null, synced: false, done: false }
  ws.on('error', () => { if (!client.done) fail('socket error') })
  ws.on('close', () => { sockets.delete(ws); if (!client.done) fail('unexpected close') })
  ws.on('message', bytes => {
    const received = now()
    try {
      const frame = JSON.parse(bytes)
      if (frame.type === 'error') fail('protocol error')
      if (frame.type === 'subscribed') client.head = frame.headSeq
      if (frame.type === 'sync_complete') {
        if (client.head === null || frame.lastSeq !== client.last || client.last < client.head || client.synced) fail('invalid sync')
        client.synced = true
      }
      if (frame.type !== 'ball') return
      if (!Number.isSafeInteger(frame.seq) || frame.matchId !== 'demo' || !Number.isFinite(Date.parse(frame.committedAt))) {
        return fail('malformed delivery')
      }
      client.events.push({ seq: frame.seq, cycle: frame.cycle, innings: frame.innings, over: frame.over,
        legal: frame.legalBalls, runs: frame.totalRuns, wickets: frame.totalWickets,
        stamp: Date.parse(frame.committedAt), received, live: client.synced })
      client.last = frame.seq
    } catch { fail('invalid frame') }
  })
  return client
}

function stats(values) {
  if (!values.length) return null
  const data = [...values].sort((a, b) => a - b)
  const pct = p => round(data[Math.ceil(data.length * p / 100) - 1])
  return { n: data.length, avg: round(data.reduce((a, b) => a + b, 0) / data.length),
    p50: pct(50), p95: pct(95), p99: pct(99), max: pct(100) }
}

// Ball.createdAt is transaction start, not generation or commit acknowledgement.
// Bound DB minus client time by the request/response pair, never use HTTP Date.
async function clockBounds() {
  if (!process.argv.includes('--database-clock')) return null
  const db = getPrismaClient()
  let low = -Infinity, high = Infinity
  for (let n = 0; n < 5; n++) {
    const before = now()
    const [row] = await db.$queryRaw`SELECT EXTRACT(EPOCH FROM clock_timestamp())::float8 * 1000 AS ms,
      EXTRACT(TIMEZONE FROM CURRENT_TIMESTAMP)::int AS zone`
    const after = now()
    if (row.zone !== 0) return null
    low = Math.max(low, row.ms - after)
    high = Math.min(high, row.ms - before)
  }
  return low <= high ? { low, high } : null
}

function close(client) {
  client.done = true
  client.ws.close(1000)
}

async function run() {
  if ((await read('/api/health', 15000)).status !== 'ok') throw Error('health')
  const startClock = await clockBounds()
  const head = (await read('/api/matches/demo')).lastSeq
  if (!Number.isSafeInteger(head) || head < 3) throw Error('invalid head')
  const since = head - 2
  phase = 'ramp'
  const group = []
  for (let n = 0; n < clients; n += 5) {
    const batch = Array.from({ length: 5 }, () => observe(since))
    group.push(...batch)
    await waitFor(() => batch.every(c => c.synced), 10000)
    await sleep(100)
  }

  phase = 'common live window'
  const anchor = Math.max(...group.map(c => c.last))
  let lateIntervals = 0
  for (let seq = anchor + 1; seq <= anchor + count; seq++) {
    await waitFor(() => group.every(c => c.last >= seq), 6500)
    const reference = group[0].events
    if (reference.at(-1).stamp - reference.at(-2).stamp > 3000) lateIntervals++
    else lateIntervals = 0
    if (lateIntervals >= 2) throw Error('sustained stalls')
  }
  const end = anchor + count
  const sample = group.map(c => c.events.filter(e => e.seq > anchor && e.seq <= end))
  const row = sample[0]
  const gaps = row.slice(1).map((e, i) => e.stamp - row[i].stamp)
  const socketGaps = sample.flatMap(events => events.slice(1).map((e, i) => e.received - events[i].received))

  phase = 'active over replay'
  const [reference, original] = group
  await waitFor(() => reference.events.at(-1).legal % 6 === 1 && reference.last === original.last, 30000)
  const cursor = original.last
  const boundary = reference.events.at(-1)
  close(original)
  await waitFor(() => reference.last >= cursor + 2 && !sockets.has(original.ws), 11000)
  const resumed = observe(cursor)
  await waitFor(() => resumed.synced && resumed.events.some(e => e.live), 12000)
  const replay = resumed.events.filter(e => !e.live)
  const activeOver = replay.length >= 2 && replay.slice(0, 2).every(e =>
    e.cycle === boundary.cycle && e.innings === boundary.innings && e.over === boundary.over)
  for (const c of [...group, resumed]) if (!c.done) close(c)
  phase = 'REST reconciliation'
  const { balls } = await read('/api/matches/demo/balls?since=' + since)
  const finishClock = await clockBounds()
  let missing = 0, duplicates = 0, outOfOrder = 0, disagreement = 0, nonLive = 0
  for (const c of [...group, resumed]) {
    const seen = new Set()
    let prior = c.since
    for (const e of c.events) {
      if (seen.has(e.seq)) duplicates++
      if (e.seq < prior) outOfOrder++
      if (e.seq > anchor && e.seq <= end && !e.live) nonLive++
      const stored = balls[e.seq - since - 1]
      if (stored?.seq !== e.seq || stored.totalRuns !== e.runs || stored.totalWickets !== e.wickets ||
          stored.legalBalls !== e.legal || Date.parse(stored.committedAt) !== e.stamp) disagreement++
      prior = e.seq
      seen.add(e.seq)
    }
    for (let seq = c.since + 1; seq <= c.last; seq++) if (!seen.has(seq)) missing++
  }
  if (balls.some((b, i) => b.seq !== since + i + 1)) disagreement++
  const results = {
    date: new Date().toISOString(), clients, first: anchor + 1, end, deliveries: count,
    expected: clients * count, received: sample.flat().length, missing, duplicates, outOfOrder, nonLive, disagreement,
    cadence: stats(gaps), over3000: gaps.filter(g => g > 3000).length,
    receiptGaps: stats(socketGaps), receiptGapsOver3000: socketGaps.filter(g => g > 3000).length,
    reconnect: { cursor, head: resumed.head, replay: replay.length, nextLive: resumed.events.find(e => e.live).seq, activeOver },
    generationLatency: 'unverified',
  }
  if (startClock && finishClock) {
    const db = getPrismaClient()
    const records = await db.$queryRaw`SELECT seq, EXTRACT(EPOCH FROM "createdAt")::float8 * 1000 AS stamp
      FROM "Ball" WHERE "matchId" = 'demo' AND seq > ${anchor} AND seq <= ${end} ORDER BY seq`
    if (records.length !== count || records.some((r, i) => r.seq !== row[i]?.seq || Math.abs(r.stamp - row[i].stamp) > 1)) throw Error('clock mismatch')
    const low = Math.min(startClock.low, finishClock.low) - 1
    const high = Math.max(startClock.high, finishClock.high) + 1
    const midpoint = (low + high) / 2
    const raw = sample.flat().map(e => e.received - e.stamp)
    const late = offset => new Set(sample.flat().filter(e => e.received - e.stamp + offset > 1000).map(e => e.seq)).size
    results.databaseStartToReceipt = { ...stats(raw.map(t => t + midpoint)), offsetMs: round(midpoint),
      uncertaintyMs: round((high - low) / 2), over1000: late(midpoint), definitelyOver: late(low), possiblyOver: late(high) }
  }
  console.log(JSON.stringify(results, null, 2))
  if (missing || duplicates || outOfOrder || nonLive || disagreement || !activeOver ||
      results.received !== results.expected || results.over3000 || results.databaseStartToReceipt?.over1000) process.exitCode = 1
}

try {
  await run()
} catch {
  console.error('Stopped during', phase, fatal || 'health, timing or connection check failed')
  process.exitCode = 1
} finally {
  for (const ws of sockets) ws.terminate()
  await disconnectPrisma()
  console.log('Remaining open sockets', [...sockets].filter(ws => ws.readyState === WebSocket.OPEN).length)
}
