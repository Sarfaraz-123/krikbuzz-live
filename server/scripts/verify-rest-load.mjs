import { performance } from 'node:perf_hooks'

const baseUrl = (process.env.LOAD_TEST_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '')
const timeoutMs = Number(process.env.LOAD_TEST_TIMEOUT_MS || 15_000)
const stages = [
  { name: 'sequential', concurrency: 1, requestsPerEndpoint: 5 },
  { name: 'five', concurrency: 5, requestsPerEndpoint: 10 },
  { name: 'ten', concurrency: 10, requestsPerEndpoint: 20 },
  { name: 'twenty', concurrency: 20, requestsPerEndpoint: 40 },
]

function percentile(sorted, fraction) {
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]
}

async function request(path) {
  const startedAt = performance.now()
  try {
    const response = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(timeoutMs) })
    await response.arrayBuffer()
    return { status: response.status, latencyMs: performance.now() - startedAt }
  } catch (error) {
    return { status: 0, latencyMs: performance.now() - startedAt, errorName: error?.name || 'Error' }
  }
}

async function runEndpoint(path, concurrency, requestCount) {
  const results = []
  for (let offset = 0; offset < requestCount; offset += concurrency) {
    const batchSize = Math.min(concurrency, requestCount - offset)
    results.push(...await Promise.all(Array.from({ length: batchSize }, () => request(path))))
    if (results.some((item) => item.status === 0 || item.status >= 500)) break
  }
  const sorted = results.map((item) => item.latencyMs).sort((a, b) => a - b)
  const statusCounts = Object.fromEntries([...new Set(results.map((item) => item.status))]
    .map((status) => [status, results.filter((item) => item.status === status).length]))
  return {
    total: results.length,
    successful: results.filter((item) => item.status >= 200 && item.status < 300).length,
    failed: results.filter((item) => item.status < 200 || item.status >= 300).length,
    statusCounts,
    averageMs: Number((results.reduce((sum, item) => sum + item.latencyMs, 0) / Math.max(1, results.length)).toFixed(2)),
    p50Ms: Number((percentile(sorted, 0.50) || 0).toFixed(2)),
    p95Ms: Number((percentile(sorted, 0.95) || 0).toFixed(2)),
    p99Ms: Number((percentile(sorted, 0.99) || 0).toFixed(2)),
    maxMs: Number((sorted.at(-1) || 0).toFixed(2)),
    errors: results.filter((item) => item.errorName).map((item) => item.errorName),
  }
}

const preflight = await fetch(`${baseUrl}/api/matches/demo`, { signal: AbortSignal.timeout(timeoutMs) })
if (!preflight.ok) throw new Error(`Read-only match preflight failed with HTTP ${preflight.status}; no load stage started`)
const snapshot = await preflight.json()
if (!Number.isSafeInteger(snapshot.lastSeq)) throw new Error('Read-only match preflight returned no valid lastSeq')
const cursor = Math.max(0, snapshot.lastSeq - 50)
const endpoints = [
  ['health', '/api/health'],
  ['matches', '/api/matches'],
  ['detail', '/api/matches/demo'],
  ['scorecard', '/api/matches/demo/scorecard'],
  ['balls', `/api/matches/demo/balls?since=${cursor}`],
]

const report = { baseUrl: new URL(baseUrl).origin, cursor, stages: [] }
for (const stage of stages) {
  const result = { name: stage.name, concurrency: stage.concurrency, endpoints: {} }
  let stageFailed = false
  for (const [name, path] of endpoints) {
    result.endpoints[name] = await runEndpoint(path, stage.concurrency, stage.requestsPerEndpoint)
    if (result.endpoints[name].failed > 0) {
      stageFailed = true
      break
    }
  }
  report.stages.push(result)
  console.log(JSON.stringify({ stage: result }))
  if (stageFailed) {
    report.stoppedAfter = stage.name
    report.stopReason = 'non-2xx or transport failure; concurrency escalation halted'
    break
  }
}
console.log(JSON.stringify({ summary: report }))
