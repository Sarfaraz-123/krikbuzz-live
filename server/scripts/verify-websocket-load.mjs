import WebSocket from 'ws'
import { readFile, stat } from 'node:fs/promises'

const baseHttp = (process.env.LOAD_TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '')
const baseWs = process.env.LOAD_TEST_WS_URL || baseHttp.replace(/^http/, 'ws')
const clientCount = Number(process.env.WS_LOAD_CLIENTS || 5)
const targetEvents = Number(process.env.WS_LOAD_EVENTS || 3)
const replayBehind = Number(process.env.WS_LOAD_REPLAY_BEHIND || 0)
const logPath = process.env.DIAGNOSTICS_LOG_FILE || 'logs/diagnostics.jsonl'
const timeoutMs = Number(process.env.WS_LOAD_TIMEOUT_MS || 45_000)
if (!Number.isSafeInteger(clientCount) || clientCount < 1 || clientCount > 50) throw new RangeError('WS_LOAD_CLIENTS must be between 1 and 50')
if (!Number.isSafeInteger(targetEvents) || targetEvents < 1) throw new RangeError('WS_LOAD_EVENTS must be a positive integer')
if (!Number.isSafeInteger(replayBehind) || replayBehind < 0) throw new RangeError('WS_LOAD_REPLAY_BEHIND must be a non-negative integer')

const logOffset = (await stat(logPath)).size
const snapshotResponse = await fetch(`${baseHttp}/api/matches/demo`)
if (!snapshotResponse.ok) throw new Error(`Read-only match preflight failed with HTTP ${snapshotResponse.status}`)
const snapshot = await snapshotResponse.json()
const since = Math.max(0, snapshot.lastSeq - replayBehind)

const clients = Array.from({ length: clientCount }, (_, index) => ({
  index,
  socket: new WebSocket(`${baseWs}/ws?matchId=demo&since=${since}`),
  events: [],
  synced: false,
  replaying: true,
  headSeq: null,
  closed: false,
}))

const syncPromises = clients.map((client) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`client ${client.index} synchronization timed out`)), timeoutMs)
  client.socket.on('message', (raw) => {
    let frame
    try { frame = JSON.parse(raw.toString()) } catch { reject(new Error(`client ${client.index} received invalid JSON`)); return }
    if (frame.type === 'error') { reject(new Error(`client ${client.index} server error: ${frame.code}`)); return }
    if (frame.type === 'subscribed') client.headSeq = frame.headSeq
    if (frame.type === 'sync_complete') {
      client.synced = true
      client.replaying = false
      clearTimeout(timer)
      resolve(frame.lastSeq)
    }
    if (frame.type === 'ball') client.events.push({ frame, receivedAtNs: process.hrtime.bigint().toString(), phase: client.replaying ? 'replay' : 'live' })
  })
  client.socket.on('error', (error) => reject(error))
  client.socket.on('close', (code) => {
    client.closed = true
    if (!client.synced && code !== 1000) reject(new Error(`client ${client.index} closed before synchronization (${code})`))
  })
}))
const allSynced = Promise.all(syncPromises)
const eventWait = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`timed out waiting for ${targetEvents} live deliveries`)), timeoutMs)
  const check = () => {
    if (clients.every((client) => client.events.filter((event) => event.phase === 'live').length >= targetEvents)) {
      clearTimeout(timer)
      resolve()
    } else setTimeout(check, 50)
  }
  check()
})

try {
  await Promise.all([allSynced, eventWait])
} finally {
  for (const client of clients) {
    if (client.socket.readyState < WebSocket.CLOSING) client.socket.close(1000, 'load check complete')
  }
  await Promise.all(clients.map((client) => new Promise((resolve) => {
    if (client.socket.readyState === WebSocket.CLOSED) return resolve()
    const timer = setTimeout(() => { client.socket.terminate(); resolve() }, 1_000)
    client.socket.once('close', () => { clearTimeout(timer); resolve() })
  })))
}

let logText = ''
for (let attempt = 0; attempt < 20; attempt += 1) {
  logText = await readFile(logPath, 'utf8')
  const cleanupCount = logText.slice(logOffset).split('\n').filter((line) => line.includes('websocket.client_cleanup') && line.includes('"matchId":"demo"')).length
  if (cleanupCount >= clientCount) break
  await new Promise((resolve) => setTimeout(resolve, 50))
}
const newRecords = logText.slice(logOffset).split('\n').filter(Boolean).map((line) => {
  try { return JSON.parse(line) } catch { return null }
}).filter(Boolean)
const generated = new Map(newRecords.filter((record) => record.event === 'simulator.delivery_generated').map((record) => [record.seq, BigInt(record.generatedAtNs)]))
const committed = new Map(newRecords.filter((record) => record.event === 'simulator.commit_acknowledged').map((record) => [record.seq, BigInt(record.commitAcknowledgedAtNs)]))
const broadcasts = new Map(newRecords.filter((record) => record.event === 'websocket.broadcast').map((record) => [record.seq, BigInt(record.broadcastCompletedAtNs)]))

const liveEventsByClient = clients.map((client) => client.events.filter((item) => item.phase === 'live'))
const seenByClient = clients.map((client) => client.events.map((item) => item.frame.seq))
const distinctSequences = [...new Set(liveEventsByClient.flat().map((item) => item.frame.seq))].sort((a, b) => a - b)
const measured = []
for (const client of clients) {
  for (const item of client.events) {
    if (item.phase !== 'live') continue
    const seq = item.frame.seq
    const received = BigInt(item.receivedAtNs)
    const generatedAt = generated.get(seq)
    const committedAt = committed.get(seq)
    const broadcastAt = broadcasts.get(seq)
    if (generatedAt && committedAt) measured.push({
      seq,
      generationToReceiptMs: Number(received - generatedAt) / 1e6,
      commitToReceiptMs: Number(received - committedAt) / 1e6,
      broadcastToReceiptMs: broadcastAt ? Number(received - broadcastAt) / 1e6 : null,
    })
  }
}
const sorted = (key) => measured.map((item) => item[key]).filter(Number.isFinite).sort((a, b) => a - b)
const p = (values, fraction) => values[Math.max(0, Math.ceil(values.length * fraction) - 1)]
const seqCounts = new Map()
for (const seq of seenByClient.flat()) seqCounts.set(seq, (seqCounts.get(seq) || 0) + 1)
const report = {
  clientsRequested: clientCount,
  clientsSynchronized: clients.filter((client) => client.synced).length,
  startCursor: since,
  replayEvents: clients.reduce((sum, client) => sum + client.events.filter((event) => event.phase === 'replay').length, 0),
  distinctLiveSequences: distinctSequences,
  perClient: liveEventsByClient.map((events, index) => {
    const sequences = events.map((event) => event.frame.seq)
    return {
      client: index,
      count: sequences.length,
      ordered: sequences.every((seq, position) => position === 0 || seq > sequences[position - 1]),
      sequences,
    }
  }),
  missingEvents: clients.reduce((sum, client) => sum + Math.max(0, targetEvents - client.events.filter((event) => event.phase === 'live').length), 0),
  duplicateEvents: [...seqCounts.values()].reduce((sum, count) => sum + Math.max(0, count - clientCount), 0),
  measuredEventReceipts: measured.length,
  generationToReceiptOver1s: measured.filter((item) => item.generationToReceiptMs > 1_000).length,
  generationToReceiptMs: { average: Number((sorted('generationToReceiptMs').reduce((a, b) => a + b, 0) / Math.max(1, measured.length)).toFixed(2)), p50: Number((p(sorted('generationToReceiptMs'), 0.5) || 0).toFixed(2)), p95: Number((p(sorted('generationToReceiptMs'), 0.95) || 0).toFixed(2)), p99: Number((p(sorted('generationToReceiptMs'), 0.99) || 0).toFixed(2)), max: Number((sorted('generationToReceiptMs').at(-1) || 0).toFixed(2)) },
  commitToReceiptMs: { average: Number((sorted('commitToReceiptMs').reduce((a, b) => a + b, 0) / Math.max(1, measured.length)).toFixed(2)), p50: Number((p(sorted('commitToReceiptMs'), 0.5) || 0).toFixed(2)), p95: Number((p(sorted('commitToReceiptMs'), 0.95) || 0).toFixed(2)), p99: Number((p(sorted('commitToReceiptMs'), 0.99) || 0).toFixed(2)), max: Number((sorted('commitToReceiptMs').at(-1) || 0).toFixed(2)) },
  postDisconnectCleanupRecords: newRecords.filter((record) => record.event === 'websocket.client_cleanup' && record.matchId === 'demo').length,
  note: 'Generation, commit acknowledgement, broadcast, and client receipt use process.hrtime monotonic nanoseconds on this same host. Replay events are classified separately and excluded from live latency and delivery counts.',
}
console.log(JSON.stringify(report))
if (report.missingEvents || report.duplicateEvents || report.perClient.some((client) => !client.ordered) || report.measuredEventReceipts < clientCount * targetEvents || report.postDisconnectCleanupRecords < clientCount) process.exitCode = 1
