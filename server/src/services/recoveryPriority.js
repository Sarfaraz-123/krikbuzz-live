import { monotonicNow, readPoolStats } from '../diagnostics.js'

// Recovery may wait for scoring. A scoring tick never waits for recovery.
const scoring = new Set()
let resumeAt = 0
let nextPageAt = 0

export function scoringStarted(matchId) {
  scoring.add(matchId)
}

export function scoringFinished(matchId, failed) {
  scoring.delete(matchId)
  resumeAt = monotonicNow() + (failed ? 2_000 : 50)
}

export async function waitForRecoverySlot(stopped, pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  while (!stopped()) {
    const now = monotonicNow()
    if (!scoring.size && now >= resumeAt && now >= nextPageAt && !readPoolStats()?.waiting) {
      nextPageAt = now + 1_000
      return true
    }
    await pause(100)
  }
  return false
}
