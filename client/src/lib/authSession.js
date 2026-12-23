import { useEffect, useState } from 'react'

const SESSION_KEY = 'krikbuzz.auth-session'
const SESSION_EVENT = 'krikbuzz:auth-session-change'

export function readAuthSession() {
  try {
    const saved = globalThis.localStorage?.getItem(SESSION_KEY)
    if (!saved) return null
    const value = JSON.parse(saved)
    if (typeof value?.token !== 'string' || !Number.isSafeInteger(value.user?.id) || typeof value.user.name !== 'string') return null
    return { token: value.token, user: value.user }
  } catch {
    return null
  }
}

function notifySessionChange() {
  if (typeof globalThis.dispatchEvent !== 'function' || typeof globalThis.Event !== 'function') return
  globalThis.dispatchEvent(new Event(SESSION_EVENT))
}

export function saveAuthSession(session) {
  try { globalThis.localStorage?.setItem(SESSION_KEY, JSON.stringify(session)) } catch { /* The session remains available in memory if storage is unavailable. */ }
  notifySessionChange()
}

export function clearAuthSession() {
  try { globalThis.localStorage?.removeItem(SESSION_KEY) } catch { /* Storage can be unavailable in private browsing. */ }
  notifySessionChange()
}

export function useAuthSession() {
  const [session, setSession] = useState(readAuthSession)
  useEffect(() => {
    const update = () => setSession(readAuthSession())
    globalThis.addEventListener?.(SESSION_EVENT, update)
    globalThis.addEventListener?.('storage', update)
    return () => {
      globalThis.removeEventListener?.(SESSION_EVENT, update)
      globalThis.removeEventListener?.('storage', update)
    }
  }, [])
  return [session, setSession]
}
