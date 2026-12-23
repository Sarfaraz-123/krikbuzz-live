import { describe, expect, it, vi } from 'vitest'
import { mergeChatMessages, recoverMissedChatMessages } from './chat.js'

function message(id) {
  return { id, matchId: 'demo', text: `message ${id}`, createdAt: new Date(1_700_000_000_000 + id).toISOString(), user: { id: 7, name: 'Fan' } }
}

describe('chat history recovery', () => {
  it('recovers every missed page after reconnect with an independent message cursor', async () => {
    const firstPage = [message(11), message(12)]
    const secondPage = [message(13)]
    const apiClient = { getChatMessages: vi.fn()
      .mockResolvedValueOnce({ messages: firstPage, hasMore: true, nextAfterId: 12 })
      .mockResolvedValueOnce({ messages: secondPage, hasMore: false, nextAfterId: null }) }
    const received = []
    const recovered = await recoverMissedChatMessages({ apiClient, matchId: 'demo', afterId: 10, onMessages: (page) => received.push(...page) })

    expect(recovered).toEqual([...firstPage, ...secondPage])
    expect(received).toEqual(recovered)
    expect(apiClient.getChatMessages.mock.calls).toEqual([
      ['demo', { afterId: 10, limit: 100 }],
      ['demo', { afterId: 12, limit: 100 }],
    ])
  })

  it('rejects a non-advancing pagination cursor instead of skipping or looping', async () => {
    const apiClient = { getChatMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: true, nextAfterId: 4 }) }
    await expect(recoverMissedChatMessages({ apiClient, matchId: 'demo', afterId: 4 })).rejects.toThrow('invalid message cursor')
  })

  it('deduplicates REST replay and live events and keeps chronological message order', () => {
    expect(mergeChatMessages([message(3), message(1)], [message(2), message(3)])).toEqual([message(1), message(2), message(3)])
  })
})
