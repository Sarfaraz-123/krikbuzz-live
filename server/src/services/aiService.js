const PROVIDERS = Object.freeze({
  groq: {
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    keyName: 'GROQ_API_KEY',
    format: 'openai',
  },
  openrouter: {
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    keyName: 'OPENROUTER_API_KEY',
    format: 'openai',
  },
  gemini: {
    endpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
    keyName: 'GEMINI_API_KEY',
    format: 'gemini',
  },
})

// Groq's Free Plan model table and Google's free-tier models are explicit
// allowlists. OpenRouter free variants carry a :free suffix; its free router
// only selects free variants. No provider fallback list is sent.
export const FREE_AI_MODELS = Object.freeze({
  groq: Object.freeze(['openai/gpt-oss-20b', 'openai/gpt-oss-120b']),
  openrouter: Object.freeze(['openrouter/free']),
  gemini: Object.freeze(['gemini-helium', 'gemini-3.8-flash']),
})

export const DEFAULT_AI_PROVIDER = 'groq'
export const DEFAULT_AI_MODEL = 'openai/gpt-oss-20b'
export const DEFAULT_AI_TIMEOUT_MS = 8_000
export const DEFAULT_AI_MAX_RETRIES = 1
const MAX_RETRIES = 2
const DEFAULT_RETRY_BASE_MS = 250
const DEFAULT_COOLDOWN_MAX_MS = 60_000

function positiveInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, max) : fallback
}

function nonNegativeInt(value, fallback, max) {
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, max) : fallback
}

function providerModelIsFree(provider, model) {
  if (provider === 'openrouter') {
    return model === 'openrouter/free' || (model.endsWith(':free') && !model.includes(','))
  }
  return FREE_AI_MODELS[provider]?.includes(model) ?? false
}

function responseText(provider, body) {
  if (provider === 'gemini') {
    const parts = body?.candidates?.[0]?.content?.parts
    if (!Array.isArray(parts)) return null
    const text = parts.map((part) => typeof part?.text === 'string' ? part.text : '').join('').trim()
    return text || null
  }
  const content = body?.choices?.[0]?.message?.content
  if (typeof content === 'string') return content.trim() || null
  if (Array.isArray(content)) {
    const text = content.filter((part) => part?.type === 'text').map((part) => part.text ?? '').join('').trim()
    return text || null
  }
  return null
}

function retryAfterMs(headers, now, capMs) {
  const raw = headers?.get?.('retry-after') ?? headers?.get?.('x-ratelimit-reset-requests') ?? headers?.get?.('x-ratelimit-reset')
  if (!raw) return 0
  const seconds = Number(raw)
  let delay
  if (Number.isFinite(seconds)) delay = seconds * 1_000
  else {
    const absoluteTime = Date.parse(raw)
    if (Number.isFinite(absoluteTime)) delay = Math.max(0, absoluteTime - now)
    else {
      const units = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }
      let total = 0
      let matched = false
      for (const part of raw.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) {
        total += Number(part[1]) * units[part[2]]
        matched = true
      }
      delay = matched ? total : 0
    }
  }
  return Math.min(Math.max(0, delay), capMs)
}

function readUsage(provider, body) {
  const usage = body?.usageMetadata ?? body?.usage ?? {}
  return {
    inputTokens: Number(usage.promptTokenCount ?? usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0,
    outputTokens: Number(usage.candidatesTokenCount ?? usage.completion_tokens ?? usage.output_tokens ?? 0) || 0,
    cost: provider === 'openrouter' ? Number(usage.cost ?? 0) || 0 : null,
  }
}

export function createAiService({
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const counters = new Map()
  const cooldowns = new Map()

  function statsFor(provider) {
    if (!counters.has(provider)) {
      counters.set(provider, {
        requests: 0,
        successes: 0,
        failures: 0,
        rateLimited: 0,
        inputTokens: 0,
        outputTokens: 0,
        lastHttpStatus: null,
        remainingRequests: null,
        remainingTokens: null,
        resetRequests: null,
        resetTokens: null,
      })
    }
    return counters.get(provider)
  }

  function getUsageSnapshot() {
    return Object.fromEntries(Object.keys(PROVIDERS).map((provider) => {
      const stats = statsFor(provider)
      return [provider, {
        ...stats,
        cooldownRemainingMs: Math.max(0, (cooldowns.get(provider) ?? 0) - now()),
      }]
    }))
  }

  async function generateText({ system, prompt, provider, model, maxTokens = 256, temperature = 0.2, reasoningEffort = 'low', responseSchema } = {}) {
    provider = provider ?? env.AI_PROVIDER ?? DEFAULT_AI_PROVIDER
    model = model ?? env.AI_MODEL ?? DEFAULT_AI_MODEL
    if (!PROVIDERS[provider]) return { ok: false, reason: 'provider_not_supported' }
    if (typeof model !== 'string' || !providerModelIsFree(provider, model)) {
      return { ok: false, reason: 'model_not_free' }
    }
    if (typeof prompt !== 'string' || !prompt.trim()) return { ok: false, reason: 'invalid_request' }

    const spec = PROVIDERS[provider]
    const apiKey = env[spec.keyName]
    if (!apiKey) return { ok: false, reason: 'not_configured' }
    const cooldownUntil = cooldowns.get(provider) ?? 0
    if (cooldownUntil > now()) {
      return { ok: false, reason: 'provider_cooldown', retryAfterMs: cooldownUntil - now() }
    }

    const timeoutMs = positiveInt(env.AI_TIMEOUT_MS, DEFAULT_AI_TIMEOUT_MS, 60_000)
    const maxRetries = nonNegativeInt(env.AI_MAX_RETRIES, DEFAULT_AI_MAX_RETRIES, MAX_RETRIES)
    const retryBaseMs = positiveInt(env.AI_RETRY_BASE_MS, DEFAULT_RETRY_BASE_MS, 5_000)
    const cooldownMaxMs = positiveInt(env.AI_COOLDOWN_MAX_MS, DEFAULT_COOLDOWN_MAX_MS, 10 * 60_000)
    const stats = statsFor(provider)

    let lastFailure = 'provider_error'
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const headers = { 'content-type': 'application/json' }
      let url
      let body
      if (spec.format === 'gemini') {
        headers['x-goog-api-key'] = apiKey
        url = `${spec.endpoint}/${model}:generateContent`
        body = {
          systemInstruction: system ? { parts: [{ text: system }] } : undefined,
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: positiveInt(maxTokens, 256, 2_048), temperature },
        }
      } else {
        headers.authorization = `Bearer ${apiKey}`
        url = spec.endpoint
        body = {
          model,
          messages: [
            ...(system ? [{ role: 'system', content: system }] : []),
            { role: 'user', content: prompt },
          ],
          [provider === 'groq' ? 'max_completion_tokens' : 'max_tokens']: positiveInt(maxTokens, 256, 2_048),
          ...(provider === 'groq' && ['low', 'medium', 'high'].includes(reasoningEffort) ? { reasoning_effort: reasoningEffort } : {}),
          ...(provider === 'groq' && responseSchema ? { response_format: { type: 'json_schema', json_schema: responseSchema } } : {}),
          temperature,
        }
      }

      stats.requests += 1
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
        stats.lastHttpStatus = response.status
        const remainingRequests = response.headers?.get?.('x-ratelimit-remaining-requests')
        const remainingTokens = response.headers?.get?.('x-ratelimit-remaining-tokens')
        if (remainingRequests !== null && remainingRequests !== undefined) stats.remainingRequests = Number(remainingRequests)
        if (remainingTokens !== null && remainingTokens !== undefined) stats.remainingTokens = Number(remainingTokens)
        const resetRequests = response.headers?.get?.('x-ratelimit-reset-requests')
        const resetTokens = response.headers?.get?.('x-ratelimit-reset-tokens')
        if (resetRequests) stats.resetRequests = resetRequests
        if (resetTokens) stats.resetTokens = resetTokens

        if (response.status === 429) {
          stats.rateLimited += 1
          stats.failures += 1
          const delay = retryAfterMs(response.headers, now(), cooldownMaxMs) || Math.min(Math.max(retryBaseMs * 4, 30_000), cooldownMaxMs)
          cooldowns.set(provider, now() + delay)
          return { ok: false, reason: 'rate_limited', retryAfterMs: delay }
        }
        if (response.status === 503 || response.status >= 500) {
          lastFailure = 'provider_unavailable'
          if (attempt < maxRetries) {
            await sleep(Math.min(retryBaseMs * (2 ** attempt), cooldownMaxMs))
            continue
          }
          stats.failures += 1
          cooldowns.set(provider, now() + Math.min(retryBaseMs * 4, cooldownMaxMs))
          return { ok: false, reason: lastFailure }
        }
        if (!response.ok) {
          stats.failures += 1
          return { ok: false, reason: response.status === 401 || response.status === 403 ? 'credentials_or_access' : 'provider_rejected' }
        }

        let parsed
        try { parsed = await response.json() } catch {
          stats.failures += 1
          return { ok: false, reason: 'invalid_response' }
        }
        const text = responseText(provider, parsed)
        if (!text) {
          stats.failures += 1
          return { ok: false, reason: 'invalid_response' }
        }
        const usage = readUsage(provider, parsed)
        // A costed response is treated as a provider contract violation. The
        // chosen route was free-only; no further request is made.
        if (provider === 'openrouter' && usage.cost > 0) {
          stats.failures += 1
          return { ok: false, reason: 'paid_response_rejected' }
        }
        stats.successes += 1
        stats.inputTokens += usage.inputTokens
        stats.outputTokens += usage.outputTokens
        return { ok: true, text, provider, model, usage }
      } catch (error) {
        lastFailure = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'network_error'
        if (attempt < maxRetries) {
          await sleep(Math.min(retryBaseMs * (2 ** attempt), cooldownMaxMs))
          continue
        }
        stats.failures += 1
        cooldowns.set(provider, now() + Math.min(retryBaseMs * 4, cooldownMaxMs))
        return { ok: false, reason: lastFailure }
      }
    }
    stats.failures += 1
    return { ok: false, reason: lastFailure }
  }

  return { generateText, getUsageSnapshot }
}

export const aiService = createAiService()
