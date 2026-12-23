import 'dotenv/config'
import { performance } from 'node:perf_hooks'
import { createAiService, FREE_AI_MODELS } from '../src/services/aiService.js'

const timeoutMs = Math.min(Math.max(Number(process.env.AI_TIMEOUT_MS) || 8_000, 1_000), 15_000)
const results = {}

async function getJson(url, headers) {
  const start = performance.now()
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    let body = null
    try { body = await response.json() } catch { /* status is enough for sanitized reporting */ }
    return { status: response.status, latencyMs: Math.round(performance.now() - start), body }
  } catch (error) {
    return { status: 'network_error', latencyMs: Math.round(performance.now() - start), category: error?.name === 'TimeoutError' ? 'timeout' : 'network_error' }
  }
}

if (process.env.GROQ_API_KEY) {
  const result = await getJson('https://api.groq.com/openai/v1/models', { authorization: `Bearer ${process.env.GROQ_API_KEY}` })
  const available = new Set((result.body?.data ?? []).map((model) => model.id))
  results.groq = {
    status: result.status,
    latencyMs: result.latencyMs,
    freeChatModels: FREE_AI_MODELS.groq.filter((id) => available.has(id)),
  }
} else results.groq = { status: 'not_configured' }

if (process.env.OPENROUTER_API_KEY) {
  const result = await getJson('https://openrouter.ai/api/v1/models', { authorization: `Bearer ${process.env.OPENROUTER_API_KEY}` })
  const freeModels = (result.body?.data ?? [])
    .filter((model) => model.id.endsWith(':free') && Number(model.pricing?.prompt) === 0 && Number(model.pricing?.completion) === 0)
    .map((model) => model.id)
  results.openrouter = {
    status: result.status,
    latencyMs: result.latencyMs,
    freeModelCount: freeModels.length,
    freeModels,
    freeRouter: 'openrouter/free',
  }
} else results.openrouter = { status: 'not_configured' }

if (process.env.GEMINI_API_KEY) {
  const result = await getJson('https://generativelanguage.googleapis.com/v1beta/models', { 'x-goog-api-key': process.env.GEMINI_API_KEY })
  const available = new Set((result.body?.models ?? [])
    .filter((model) => (model.supportedGenerationMethods ?? []).includes('generateContent'))
    .map((model) => String(model.name ?? '').replace(/^models\//, '')))
  results.gemini = {
    status: result.status,
    latencyMs: result.latencyMs,
    configuredFreeTierModels: FREE_AI_MODELS.gemini.filter((id) => available.has(id)),
  }
} else results.gemini = { status: 'not_configured' }

if (process.env.AI_PROVIDER_PROBE === 'true') {
  const service = createAiService()
  const start = performance.now()
  const result = await service.generateText({
    system: 'Reply with one short acknowledgement.',
    prompt: 'Reply with OK.',
    maxTokens: 32,
    temperature: 0,
  })
  results.configuredProbe = {
    provider: process.env.AI_PROVIDER || 'groq',
    model: process.env.AI_MODEL || 'openai/gpt-oss-20b',
    ok: result.ok,
    reason: result.reason,
    latencyMs: Math.round(performance.now() - start),
  }
}

process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)
