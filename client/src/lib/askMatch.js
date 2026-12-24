export function createAskMatchSubmitter({ apiClient, matchId }) {
  if (!apiClient || typeof apiClient.askMatch !== 'function') throw new TypeError('An Ask the Match API client is required')
  if (typeof matchId !== 'string' || !matchId) throw new TypeError('A match ID is required')

  let pending = false
  let controller = null
  let generation = 0

  return {
    get pending() { return pending },
    async submit(question) {
      if (pending) return { ignored: true }
      const normalized = typeof question === 'string' ? question.trim() : ''
      if (normalized.length < 3 || normalized.length > 300) throw new TypeError('Question must contain 3 to 300 characters')

      pending = true
      const activeGeneration = ++generation
      controller = new AbortController()
      try {
        const answer = await apiClient.askMatch(matchId, normalized, { signal: controller.signal })
        return activeGeneration === generation ? { answer } : { ignored: true }
      } finally {
        if (activeGeneration === generation) {
          pending = false
          controller = null
        }
      }
    },
    cancel() {
      generation += 1
      controller?.abort()
      controller = null
      pending = false
    },
  }
}
