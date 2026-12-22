import { describe, expect, it } from 'vitest'
import { applyDelivery, bucketForRuns, scorePrediction } from '../src/simulator/scoring.js'
import { calculateMatchResult } from '../src/simulator/runner.js'

const start = { runs: 0, wickets: 0, legalBalls: 0, target: null }

describe('delivery scoring', () => {
  it('adds a wide to the team total without advancing legal balls', () => {
    const next = applyDelivery(start, {
      batRuns: 0,
      extras: 1,
      isLegal: false,
      isWicket: false,
    })

    expect(next).toMatchObject({ runs: 1, wickets: 0, legalBalls: 0, overNumber: 1, ballNumber: 1 })
  })

  it('adds a no-ball plus bat runs and does not advance legal balls', () => {
    const next = applyDelivery(start, {
      batRuns: 1,
      extras: 1,
      isLegal: false,
      isWicket: false,
    })

    expect(next).toMatchObject({ runs: 2, legalBalls: 0, teamRuns: 2 })
  })

  it('counts a wicket on a legal delivery', () => {
    const next = applyDelivery(start, {
      batRuns: 0,
      extras: 0,
      isLegal: true,
      isWicket: true,
    })

    expect(next).toMatchObject({ wickets: 1, legalBalls: 1, inningsComplete: false })
  })

  it('ends a chase as soon as the target is reached', () => {
    expect(applyDelivery({ runs: 8, wickets: 2, legalBalls: 11, target: 10 }, {
      batRuns: 2, extras: 0, isLegal: true, isWicket: false,
    })).toMatchObject({ runs: 10, legalBalls: 12, inningsComplete: true })
  })

  it('ends an innings on the tenth wicket or the 120th legal delivery', () => {
    const allOut = applyDelivery({ runs: 4, wickets: 9, legalBalls: 40, target: 20 }, {
      batRuns: 0, extras: 0, isLegal: true, isWicket: true,
    })
    const quotaReached = applyDelivery({ runs: 30, wickets: 4, legalBalls: 119, target: null }, {
      batRuns: 0, extras: 0, isLegal: true, isWicket: false,
    })

    expect(allOut).toMatchObject({ wickets: 10, inningsComplete: true })
    expect(quotaReached).toMatchObject({ legalBalls: 120, inningsComplete: true })
  })

  it('calculates defending wins, chase wins, and ties from authoritative innings totals', () => {
    const match = {
      teamAId: 1, teamBId: 2,
      teamA: { name: 'India' }, teamB: { name: 'Australia' },
    }
    const chase = { target: 101, battingTeamId: 2, bowlingTeamId: 1 }

    expect(calculateMatchResult(chase, { runs: 99, wickets: 4 }, match)).toBe('India won by 1 run')
    expect(calculateMatchResult(chase, { runs: 101, wickets: 3 }, match)).toBe('Australia won by 7 wickets')
    expect(calculateMatchResult(chase, { runs: 100, wickets: 10 }, match)).toBe('Match tied')
  })

  it('starts the next over after six legal balls', () => {
    const afterFive = { runs: 0, wickets: 0, legalBalls: 5, target: null }
    const sixth = applyDelivery(afterFive, {
      batRuns: 0,
      extras: 0,
      isLegal: true,
      isWicket: false,
    })
    const nextOver = applyDelivery(sixth, {
      batRuns: 1,
      extras: 0,
      isLegal: true,
      isWicket: false,
    })

    expect(sixth).toMatchObject({ legalBalls: 6, overNumber: 1, ballNumber: 6, overComplete: true })
    expect(nextOver).toMatchObject({ legalBalls: 7, overNumber: 2, ballNumber: 1 })
  })

  it('settles a pick as correct, adjacent, or distant', () => {
    expect(scorePrediction('0-5', 4)).toBe(10)
    expect(scorePrediction('0-5', 8)).toBe(3)
    expect(scorePrediction('0-5', 14)).toBe(0)
  })

  it('uses the 5/6 and 10/11 bucket boundaries', () => {
    expect([5, 6, 10, 11].map(bucketForRuns)).toEqual(['0-5', '6-10', '6-10', '11+'])
  })
})
