import { describe, expect, it, vi } from 'vitest'
import { CHAT_MODERATION_SERVER_TIMEOUT_MS, CHAT_MODERATION_TIMEOUT_MS, DEFAULT_CHAT_MODERATION_MODEL, createChatModerator } from '../src/services/chatModeration.js'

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
