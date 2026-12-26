// The same exact browser origins apply to HTTP requests and socket upgrades.
// Non-browser clients without Origin still use the normal route/auth checks.
export function browserOrigins(value = process.env.BROWSER_ORIGINS) {
  if (!value?.trim()) return null
  const origins = new Set()
  for (const entry of value.split(',')) {
    const raw = entry.trim()
    const url = URL.parse(raw)
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.origin !== raw) {
      throw new Error('BROWSER_ORIGINS requires comma-separated HTTP(S) origins without paths')
    }
    origins.add(url.origin)
  }
  return origins
}

export function permitsOrigin(origins, origin) {
  return !origins || origin === undefined || origins.has(origin)
}
