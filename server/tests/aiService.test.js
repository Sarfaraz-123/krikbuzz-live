import { describe, expect, it, vi } from 'vitest'
import { createAiService } from '../src/services/aiService.js'

function openAiResponse(status, content = 'ready', usage = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'x-ratelimit-remaining-requests': '7' }),
    json: async () => ({ choices: [{ message: { content } }], usage }),
  }
}

describe('reusable free-only AI service', () => {
  it('limits structured output requests to opt-in Groq calls', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(openAiResponse(200))
    const service = createAiService({ env: { GROQ_API_KEY: 'test', OPENROUTER_API_KEY: 'test' }, fetchImpl })
    const responseSchema = { name: 'test', strict: true, schema: { type: 'object' } }
    await service.generateText({ prompt: 'one', responseSchema })
    await service.generateText({ prompt: 'two', provider: 'openrouter', model: 'openrouter/free', responseSchema })
    await service.generateText({ prompt: 'three' })
    expect(fetchImpl.mock.calls.map(([, options]) => JSON.parse(options.body).response_format)).toEqual([
      { type: 'json_schema', json_schema: responseSchema }, undefined, undefined,
    ])
  })

  it('uses the selected provider and rejects paid or unapproved models before network access', async () => {
    const fetchImpl = vi.fn()
    const service = createAiService({ env: { AI_PROVIDER: 'groq', AI_MODEL: 'llama-3.3-70b-versatile', GROQ_API_KEY: 'test' }, fetchImpl })
    await expect(service.generateText({ prompt: 'comment' })).resolves.toEqual({ ok: false, reason: 'model_not_free' })
    expect(fetchImpl).not.toHaveBeenCalled()

    const openrouter = createAiService({ env: { AI_PROVIDER: 'openrouter', AI_MODEL: 'vendor/model', OPENROUTER_API_KEY: 'test' }, fetchImpl })
    await expect(openrouter.generateText({ prompt: 'comment' })).resolves.toEqual({ ok: false, reason: 'model_not_free' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('returns a sanitized not-configured result without making a request', async () => {
    const fetchImpl = vi.fn()
    const service = createAiService({ env: { AI_PROVIDER: 'gemini', AI_MODEL: 'gemini-helium' }, fetchImpl })
    await expect(service.generateText({ prompt: 'hello' })).resolves.toEqual({ ok: false, reason: 'not_configured' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('parses a successful Groq completion and tracks safe usage and quota headers', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(openAiResponse(200, 'Ball commentary', { prompt_tokens: 12, completion_tokens: 7 }))
    const service = createAiService({ env: { GROQ_API_KEY: 'secret', AI_PROVIDER: 'groq', AI_MODEL: 'openai/gpt-oss-20b' }, fetchImpl })
    await expect(service.generateText({ system: 'system', prompt: 'ball' })).resolves.toMatchObject({
      ok: true, text: 'Ball commentary', provider: 'groq', model: 'openai/gpt-oss-20b',
      usage: { inputTokens: 12, outputTokens: 7 },
    })
    const [{ 0: url, 1: options }] = fetchImpl.mock.calls
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions')
    expect(options.headers.authorization).toBe('Bearer secret')
    expect(JSON.parse(options.body).model).toBe('openai/gpt-oss-20b')
    expect(JSON.parse(options.body).max_completion_tokens).toBe(256)
    expect(JSON.parse(options.body).reasoning_effort).toBe('low')
    expect(service.getUsageSnapshot().groq).toMatchObject({ requests: 1, successes: 1, inputTokens: 12, outputTokens: 7, remainingRequests: 7 })
  })

  it('retries a transient 503 only within the configured bound', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(openAiResponse(503))
      .mockResolvedValueOnce(openAiResponse(503))
      .mockResolvedValueOnce(openAiResponse(200, 'Recovered'))
    const sleep = vi.fn().mockResolvedValue(undefined)
    const service = createAiService({
      env: { GROQ_API_KEY: 'test', AI_MAX_RETRIES: '2', AI_RETRY_BASE_MS: '10' }, fetchImpl, sleep,
    })
    await expect(service.generateText({ prompt: 'hello' })).resolves.toMatchObject({ ok: true, text: 'Recovered' })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(sleep).toHaveBeenNthCalledWith(1, 10)
    expect(sleep).toHaveBeenNthCalledWith(2, 20)
  })

  it('allows retries to be disabled explicitly', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(openAiResponse(503))
    const service = createAiService({ env: { GROQ_API_KEY: 'test', AI_MAX_RETRIES: '0' }, fetchImpl })
    await expect(service.generateText({ prompt: 'hello' })).resolves.toEqual({ ok: false, reason: 'provider_unavailable' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('bounds timeout retries and enters provider cooldown after exhaustion', async () => {
    let time = 100
    const timeout = Object.assign(new Error('private provider detail'), { name: 'TimeoutError' })
    const fetchImpl = vi.fn().mockRejectedValue(timeout)
    const service = createAiService({
      env: { GROQ_API_KEY: 'test', AI_MAX_RETRIES: '1', AI_RETRY_BASE_MS: '10' },
      fetchImpl,
      now: () => time,
      sleep: async (ms) => { time += ms },
    })
    await expect(service.generateText({ prompt: 'hello' })).resolves.toMatchObject({ ok: false, reason: 'timeout' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    await expect(service.generateText({ prompt: 'hello' })).resolves.toMatchObject({ ok: false, reason: 'provider_cooldown' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(service.getUsageSnapshot())).not.toContain('private provider detail')
  })

  it('applies Retry-After cooldown on 429 and does not spend another request', async () => {
    let time = 1_000
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: false, status: 429,
      headers: new Headers({ 'retry-after': '4' }),
      json: async () => ({}),
    })
    const service = createAiService({ env: { GROQ_API_KEY: 'test' }, fetchImpl, now: () => time })
    await expect(service.generateText({ prompt: 'hello' })).resolves.toEqual({ ok: false, reason: 'rate_limited', retryAfterMs: 4_000 })
    await expect(service.generateText({ prompt: 'hello' })).resolves.toEqual({ ok: false, reason: 'provider_cooldown', retryAfterMs: 4_000 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(service.getUsageSnapshot().groq.rateLimited).toBe(1)
  })

  it('uses provider reset metadata when Retry-After is omitted', async () => {
    let time = 10_000
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: false, status: 429,
      headers: new Headers({ 'x-ratelimit-reset-requests': '2m59.5s', 'x-ratelimit-remaining-requests': '0' }),
      json: async () => ({}),
    })
    const service = createAiService({
      env: { GROQ_API_KEY: 'test', AI_COOLDOWN_MAX_MS: '300000' }, fetchImpl, now: () => time,
    })
    await expect(service.generateText({ prompt: 'hello' })).resolves.toEqual({ ok: false, reason: 'rate_limited', retryAfterMs: 179_500 })
    expect(service.getUsageSnapshot().groq).toMatchObject({ remainingRequests: 0, resetRequests: '2m59.5s' })
  })

  it('handles malformed provider output without returning raw content', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200, headers: new Headers(), json: async () => ({ choices: [] }) })
    const service = createAiService({ env: { GROQ_API_KEY: 'test' }, fetchImpl })
    await expect(service.generateText({ prompt: 'hello' })).resolves.toEqual({ ok: false, reason: 'invalid_response' })
  })

  it('supports Gemini through a server-side header and its native response shape', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true, status: 200, headers: new Headers(),
      json: async () => ({ candidates: [{ content: { parts: [{ text: 'Grounded result' }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3 } }),
    })
    const service = createAiService({ env: { AI_PROVIDER: 'gemini', AI_MODEL: 'gemini-helium', GEMINI_API_KEY: 'secret' }, fetchImpl })
    await expect(service.generateText({ system: 'system', prompt: 'question' })).resolves.toMatchObject({
      ok: true, text: 'Grounded result', provider: 'gemini', model: 'gemini-helium',
      usage: { inputTokens: 4, outputTokens: 3 },
    })
    const [url, options] = fetchImpl.mock.calls[0]
    expect(url).toContain('/models/gemini-helium:generateContent')
    expect(url).not.toContain('secret')
    expect(options.headers['x-goog-api-key']).toBe('secret')
  })

  it('rejects an OpenRouter response that reports a nonzero cost', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(openAiResponse(200, 'Should not be accepted', { cost: 0.01 }))
    const service = createAiService({
      env: { AI_PROVIDER: 'openrouter', AI_MODEL: 'provider/model:free', OPENROUTER_API_KEY: 'test' }, fetchImpl,
    })
    await expect(service.generateText({ prompt: 'hello' })).resolves.toEqual({ ok: false, reason: 'paid_response_rejected' })
    expect(service.getUsageSnapshot().openrouter.successes).toBe(0)
  })
})
