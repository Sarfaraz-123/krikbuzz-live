export const chatPosition = message => message.publicationId ?? message.id

export function mergeChatMessages(current, incoming, limit = 300) {
  const byId = new Map(current.map((message) => [message.id, message]))
  for (const message of incoming) {
    if (!byId.has(message.id)) byId.set(message.id, message)
  }
  if (byId.size === current.length) return current
  const ordered = [...byId.values()].sort((left, right) => chatPosition(left) - chatPosition(right))
  return Number.isFinite(limit) ? ordered.slice(-limit) : ordered
}

export async function recoverMissedChatMessages({ apiClient, matchId, afterId, published, signal, onMessages = () => {} }) {
  if (!Number.isSafeInteger(afterId) || afterId < 0) throw new TypeError('afterId must be a non-negative integer')
  let cursor = afterId
  const recovered = []
  for (;;) {
    const page = await apiClient.getChatMessages(matchId, { afterId: cursor, limit: 100, ...(published && { published }), ...(signal && { signal }) })
    recovered.push(...page.messages)
    if (page.messages.length) onMessages(page.messages)
    if (!page.hasMore) return recovered
    if (!Number.isSafeInteger(page.nextAfterId) || page.nextAfterId <= cursor) {
      throw new Error('Chat recovery returned an invalid message cursor.')
    }
    cursor = page.nextAfterId
  }
}
