import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { api, createWebSocketUrl } from './api.js'
import { createMatchSyncSession } from './matchSync.js'

export function useMatchSync(matchId, apiClient = api) {
  const session = useMemo(() => createMatchSyncSession({
    matchId,
    api: apiClient,
    webSocketUrl: (id, since) => createWebSocketUrl({ matchId: id, since }),
  }), [matchId, apiClient])

  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot)

  useEffect(() => {
    session.start()
    return () => session.stop()
  }, [session])

  return { ...snapshot, session, retry: () => session.retry(), retryHistory: () => session.retryHistory() }
}
