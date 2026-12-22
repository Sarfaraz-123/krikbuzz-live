import { useEffect, useRef, useState } from 'react'
import { api as defaultApi } from './api.js'

const REFRESH_INTERVAL_MS = 30_000

export function useMatches(apiClient = defaultApi) {
  const [matches, setMatches] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const refreshRef = useRef(null)

  useEffect(() => {
    let active = true
    let loaded = false
    let inFlight = false
    let controller = null

    async function load(force = false) {
      if (inFlight && !force) return
      if (force) controller?.abort()
      const requestController = new AbortController()
      controller = requestController
      inFlight = true
      if (!loaded || force) setLoading(true)
      try {
        const rows = await apiClient.getMatches({ signal: requestController.signal })
        if (!active) return
        setMatches(rows)
        setError(null)
        loaded = true
      } catch (requestError) {
        if (!active || requestError?.name === 'AbortError') return
        setError(requestError)
        loaded = true
      } finally {
        if (active && controller === requestController) {
          inFlight = false
          setLoading(false)
        }
      }
    }

    const refreshOnFocus = () => { void load() }
    refreshRef.current = () => load(true)
    void load()
    const interval = globalThis.setInterval(() => { void load() }, REFRESH_INTERVAL_MS)
    globalThis.addEventListener?.('focus', refreshOnFocus)

    return () => {
      active = false
      refreshRef.current = null
      controller?.abort()
      globalThis.clearInterval(interval)
      globalThis.removeEventListener?.('focus', refreshOnFocus)
    }
  }, [apiClient])

  return {
    matches,
    loading,
    error,
    state: loading && matches.length === 0 ? 'loading' : error && matches.length === 0 ? 'error' : 'ready',
    retry() { void refreshRef.current?.() },
  }
}
