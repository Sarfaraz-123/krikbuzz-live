const CACHE_PREFIX = 'krikbuzz.scorecard.'

function isValidEntry(entry, matchId) {
  return entry && entry.match?.id === matchId && entry.scorecard?.matchId === matchId &&
    entry.match.teamA && entry.match.teamB && entry.match.scoreboard &&
    Array.isArray(entry.match.innings) && Array.isArray(entry.scorecard.innings) &&
    Number.isSafeInteger(entry.match.lastSeq) && entry.match.lastSeq >= 0 &&
    Number.isSafeInteger(entry.scorecard.lastSeq) && entry.scorecard.lastSeq >= 0 &&
    typeof entry.updatedAt === 'string' && Number.isFinite(Date.parse(entry.updatedAt))
}

export function loadCachedScorecard(matchId) {
  try {
    const entry = JSON.parse(globalThis.localStorage?.getItem(`${CACHE_PREFIX}${matchId}`) ?? 'null')
    return isValidEntry(entry, matchId) ? entry : null
  } catch {
    return null
  }
}

export function saveCachedScorecard(match, scorecard, updatedAt = new Date().toISOString()) {
  if (!match?.id || scorecard?.matchId !== match.id) throw new TypeError('Matching public match and scorecard snapshots are required')
  const entry = { match, scorecard, updatedAt }
  try {
    const storage = globalThis.localStorage
    if (!storage) return null
    storage.setItem(`${CACHE_PREFIX}${match.id}`, JSON.stringify(entry))
  } catch {
    return null
  }
  return updatedAt
}
