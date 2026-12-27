import { afterEach, describe, expect, it } from 'vitest'
import { loadCachedScorecard, saveCachedScorecard } from './scorecardCache.js'

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

function installStorage() {
  const values = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    },
  })
  return values
}

afterEach(() => {
  if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage)
  else delete globalThis.localStorage
})

describe('public scorecard cache', () => {
  it('persists and validates snapshots under a match-scoped key', () => {
    const values = installStorage()
    const match = {
      id: 'demo', lastSeq: 14, teamA: {}, teamB: {}, scoreboard: {}, innings: [],
    }
    const scorecard = { matchId: 'demo', lastSeq: 14, innings: [] }
    const updatedAt = '2026-12-27T12:00:00.000Z'

    expect(saveCachedScorecard(match, scorecard, updatedAt)).toBe(updatedAt)
    expect(loadCachedScorecard('demo')).toEqual({ match, scorecard, updatedAt })
    expect([...values.keys()]).toEqual(['krikbuzz.scorecard.demo'])
    expect(loadCachedScorecard('another-match')).toBeNull()
  })

  it('ignores malformed cache entries and tolerates unavailable storage', () => {
    const values = installStorage()
    values.set('krikbuzz.scorecard.demo', '{"match":{"id":"different"}}')
    expect(loadCachedScorecard('demo')).toBeNull()

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new Error('Storage is unavailable') },
    })
    expect(loadCachedScorecard('demo')).toBeNull()
    expect(saveCachedScorecard({ id: 'demo' }, { matchId: 'demo' })).toBeNull()
  })
})
