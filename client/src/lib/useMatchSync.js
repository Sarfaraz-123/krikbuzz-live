import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { api, createWebSocketUrl } from './api.js'
import { createMatchSyncSession } from './matchSync.js'

export function useMatchSync(matchId, apiClient = api) {
  const [isOnline, setIsOnline] = useState(() => globalThis.navigator?.onLine !== false)
  const session = useMemo(() => createMatchSyncSession({
    matchId,
    api: apiClient,
    webSocketUrl: (id, since, commentarySince) => createWebSocketUrl({ matchId: id, since, commentarySince }),
  }), [matchId, apiClient])

  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot)

  useEffect(() => {
    session.start()
    return () => session.stop()
  }, [session])

  useEffect(() => {
    function onOffline() {
      setIsOnline(false)
      session.pause()
    }
    function onOnline() {
      setIsOnline(true)
      void session.retry()
    }
    globalThis.addEventListener?.('offline', onOffline)
    globalThis.addEventListener?.('online', onOnline)
    if (globalThis.navigator?.onLine === false) session.pause()
    return () => {
      globalThis.removeEventListener?.('offline', onOffline)
      globalThis.removeEventListener?.('online', onOnline)
    }
  }, [session])

  return { ...snapshot, isOnline, session, retry: () => session.retry(), retryHistory: () => session.retryHistory() }
}
