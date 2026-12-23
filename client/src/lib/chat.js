export function mergeChatMessages(current, incoming, limit = 300) {
  const byId = new Map(current.map((message) => [message.id, message]))
  for (const message of incoming) byId.set(message.id, message)
  const ordered = [...byId.values()].sort((left, right) => left.id - right.id)
  return Number.isFinite(limit) ? ordered.slice(-limit) : ordered
}

export async function recoverMissedChatMessages({ apiClient, matchId, afterId, onMessages = () => {} }) {
  if (!Number.isSafeInteger(afterId) || afterId < 0) throw new TypeError('afterId must be a non-negative integer')
  let cursor = afterId
  const recovered = []
  for (;;) {
    const page = await apiClient.getChatMessages(matchId, { afterId: cursor, limit: 100 })
    recovered.push(...page.messages)
    if (page.messages.length) onMessages(page.messages)
    if (!page.hasMore) return recovered
    if (!Number.isSafeInteger(page.nextAfterId) || page.nextAfterId <= cursor) {
      throw new Error('Chat recovery returned an invalid message cursor.')
    }
    cursor = page.nextAfterId
  }
}
