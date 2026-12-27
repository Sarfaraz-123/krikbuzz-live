import { describe, expect, it, vi } from 'vitest'
import { CHAT_MODERATION_SERVER_TIMEOUT_MS, DEFAULT_CHAT_MODERATION_MODEL, createChatModerator } from '../src/services/chatModeration.js'

function fakeClient(response) {
  const generateContent = vi.fn().mockResolvedValue(response)
  return { client: { models: { generateContent } }, generateContent }
}

describe('Gemini chat moderation', () => {
  it('uses structured output and automatically returns a safe decision', async () => {
    const { client, generateContent } = fakeClient({ text: '{"classification":"safe"}' })
    const clientFactory = vi.fn(() => client)
    const moderate = createChatModerator({ apiKey: 'test-key', clientFactory })

    await expect(moderate('Great shot!')).resolves.toEqual({ decision: 'safe' })
    expect(clientFactory).toHaveBeenCalledTimes(1)
    const request = generateContent.mock.calls[0][0]
    expect(request.model).toBe(DEFAULT_CHAT_MODERATION_MODEL)
    expect(request.config.responseMimeType).toBe('application/json')
    expect(request.config.responseJsonSchema.properties.classification.enum).toEqual(['safe', 'abusive', 'uncertain'])
    expect(request.config.httpOptions.timeout).toBe(CHAT_MODERATION_SERVER_TIMEOUT_MS)
    expect(request.config.abortSignal.aborted).toBe(false)
    expect(request.config.abortSignal).toBeInstanceOf(AbortSignal)
    expect(request.contents).toContain('Great shot!')
  })

  it('returns abusive and uncertain classifications without trusting free-form output', async () => {
    const abusive = createChatModerator({ apiKey: 'test-key', clientFactory: () => fakeClient({ text: '{"classification":"abusive"}' }).client })
    const uncertain = createChatModerator({ apiKey: 'test-key', clientFactory: () => fakeClient({ text: '{"classification":"uncertain"}' }).client })
    await expect(abusive('threat')).resolves.toEqual({ decision: 'abusive' })
    await expect(uncertain('ambiguous')).resolves.toEqual({ decision: 'review', reason: 'uncertain' })
  })

  it('fails closed when no API key is configured without creating a Gemini client', async () => {
    const clientFactory = vi.fn()
    const moderate = createChatModerator({ apiKey: '', clientFactory })
    await expect(moderate('A fan message')).resolves.toEqual({ decision: 'review', reason: 'not_configured' })
    expect(clientFactory).not.toHaveBeenCalled()
  })

  it.each([
    [Object.assign(new Error('request took too long'), { name: 'TimeoutError' }), 'timeout'],
    [Object.assign(new Error('provider rate limited'), { status: 429 }), 'quota'],
    [Object.assign(new Error('provider busy'), { status: 503 }), 'provider_unavailable'],
    [new Error('provider unavailable'), 'provider_error'],
    [new Error('malformed JSON'), 'invalid_response'],
  ])('routes provider failure to manual review (%s)', async (error, reason) => {
    const response = error.message === 'malformed JSON' ? { text: 'not-json' } : null
    const moderate = createChatModerator({
      apiKey: 'test-key',
      clientFactory: () => ({ models: { generateContent: response ? vi.fn().mockResolvedValue(response) : vi.fn().mockRejectedValue(error) } }),
    })
    await expect(moderate('A fan message')).resolves.toEqual({ decision: 'review', reason })
  })
})

describe('bounded multilingual moderation', () => {
  it.each(['f.u.c.k you!', 'go kill yourself', 'f**k you', 'FUUUck you', 'behench0d', 'm@darchod', 'b h e n c h o d', 'chut1ya', 'चूतिया', 'मादरचोद'])(
    'rejects a clear abusive variation before contacting any model (%s)', async text => {
      const clientFactory = vi.fn()
      const moderate = createChatModerator({ apiKey: 'test', clientFactory })
      expect(await moderate(text)).toEqual({ decision: 'abusive' })
      expect(clientFactory).not.toHaveBeenCalled()
    })

  it.each(['BC won the toss', 'He smashed it! Kill the run rate', 'Wicket gir gaya!', 'क्या शानदार छक्का!', 'Poor fielding by India'])(
    'defers ordinary cricket language to the classifier (%s)', async text => {
      const { client, generateContent } = fakeClient({ text: '{"classification":"safe"}' })
      const fetchImpl = vi.fn()
      const moderate = createChatModerator({ apiKey: 'test', clientFactory: () => client, groqKey: 'mock', fetchImpl })
      expect(await moderate(text)).toEqual({ decision: 'safe' })
      expect(generateContent).toHaveBeenCalledOnce()
      expect(fetchImpl).not.toHaveBeenCalled()
    })

  it('does not override uncertainty or a provider safety block with a second opinion', async () => {
    const fetchImpl = vi.fn()
    for (const response of [{ text: '{"classification":"uncertain"}' }, { promptFeedback: { blockReason: 'SAFETY' } }]) {
      const moderate = createChatModerator({ apiKey: 'test', clientFactory: () => fakeClient(response).client, groqKey: 'mock', fetchImpl })
      expect((await moderate('ambiguous')).decision).toBe('review')
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('cools a rate limited provider, rejects malformed fallback and uses only the free router', async () => {
    const client = { models: { generateContent: vi.fn().mockRejectedValue({ status: 429 }) } }
    const mock = value => ({ ok: true, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: value } }] }) })
    const fetchImpl = vi.fn().mockResolvedValueOnce(mock('{"classification":"safe","override":true}'))
      .mockResolvedValueOnce(mock('{"classification":"abusive"}')).mockResolvedValueOnce(mock('not json'))
    const moderate = createChatModerator({ apiKey: 'mock', clientFactory: () => client, groqKey: 'mock', openRouterKey: 'mock', fetchImpl })
    expect(await moderate('first')).toEqual({ decision: 'abusive' })
    expect(await moderate('second')).toMatchObject({ decision: 'review' })
    expect(client.models.generateContent).toHaveBeenCalledOnce()
    expect(fetchImpl.mock.calls.map(([, options]) => JSON.parse(options.body).model))
      .toEqual(['openai/gpt-oss-120b', 'openrouter/free', 'openrouter/free'])
  })

  it('bounds ignored SDK aborts and slow fallbacks together and clears all timers', async () => {
    vi.useFakeTimers()
    try {
      const never = () => new Promise(() => {})
      const fetchImpl = vi.fn(never)
      const moderate = createChatModerator({ apiKey: 'mock', clientFactory: () => ({ models: { generateContent: never } }),
        groqKey: 'mock', openRouterKey: 'mock', fetchImpl, timeoutMs: 1300 })
      const result = moderate('slow services')
      await vi.advanceTimersByTimeAsync(1300)
      expect(await result).toMatchObject({ decision: 'review', reason: 'timeout' })
      expect(fetchImpl).toHaveBeenCalledOnce()
      expect(fetchImpl.mock.calls[0][1].signal.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it.each([[401, 'credentials_or_access'], [403, 'credentials_or_access'], [404, 'model_unavailable'], [400, 'request_rejected']])(
    'sanitizes provider error classification %i', async (status, reason) => {
      const moderate = createChatModerator({ apiKey: 'mock',
        clientFactory: () => ({ models: { generateContent: vi.fn().mockRejectedValue({ status, message: 'private' }) } }) })
      expect(await moderate('Go team')).toEqual({ decision: 'review', reason })
    })
})
