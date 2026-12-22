import { describe, expect, it } from 'vitest'
import { ballHistoryFixture, matchDetailFixtures, matchListFixture, scorecardFixtures } from '../data/fixtures.js'
import { chaseSummary, describeDelivery, formatDeliveryNotation, formatOvers } from './cricket.js'

describe('cricket presentation helpers', () => {
  it('keeps match, scorecard, and delivery fixtures aligned with the backend response contracts', () => {
    expect(matchListFixture).toHaveProperty('matches')
    expect(matchListFixture.matches[0]).not.toHaveProperty('innings')
    expect(Object.keys(matchListFixture.matches[0]).sort()).toEqual([
      'createdAt', 'currentCycle', 'id', 'lastSeq', 'scoreboard', 'status', 'teamA', 'teamB', 'updatedAt',
    ])
    expect(Object.keys(matchDetailFixtures.get('demo')).sort()).toEqual([
      'createdAt', 'currentCycle', 'id', 'innings', 'lastSeq', 'scoreboard', 'status', 'teamA', 'teamB', 'updatedAt',
    ])
    expect(matchDetailFixtures.get('demo')).toMatchObject({
      id: 'demo', status: 'live', currentCycle: 1, lastSeq: 141,
      teamA: { id: expect.any(Number), code: 'IND' },
      teamB: { id: expect.any(Number), code: 'AUS' },
      scoreboard: { runs: expect.any(Number), wickets: expect.any(Number), legalBalls: expect.any(Number), runRate: expect.any(Number) },
      innings: expect.any(Array),
    })
    expect(matchDetailFixtures.get('demo').innings[0]).toHaveProperty('cycle', 1)
    expect(Object.keys(matchDetailFixtures.get('demo').scoreboard).sort()).toEqual([
      'battingTeam', 'bowlingTeam', 'cycle', 'id', 'legalBalls', 'number', 'overs', 'result', 'runRate', 'runs', 'status', 'target', 'wickets',
    ])
    expect(scorecardFixtures.get('demo')).toMatchObject({ matchId: 'demo', status: 'live', cycle: 1, lastSeq: 141 })
    expect(Object.keys(scorecardFixtures.get('demo')).sort()).toEqual(['cycle', 'innings', 'lastSeq', 'matchId', 'status'])
    expect(scorecardFixtures.get('demo').innings[0]).not.toHaveProperty('cycle')
    expect(Object.keys(scorecardFixtures.get('demo').innings[0]).sort()).toEqual([
      'batting', 'battingTeam', 'bowling', 'bowlingTeam', 'id', 'legalBalls', 'number', 'overs', 'result', 'runRate', 'runs', 'status', 'target', 'wickets',
    ])
    expect(Object.keys(ballHistoryFixture.balls[0]).sort()).toEqual([
      'ball', 'batRuns', 'batsman', 'bowler', 'committedAt', 'cycle', 'extraType', 'extras', 'innings',
      'isLegal', 'isWicket', 'legalBalls', 'matchId', 'nonStriker', 'over', 'runs', 'seq', 'totalRuns',
      'totalWickets', 'type',
    ])
  })

  it('formats overs from legal-ball counts instead of decimal division', () => {
    expect(formatOvers(0)).toBe('0.0')
    expect(formatOvers(6)).toBe('1.0')
    expect(formatOvers(99)).toBe('16.3')
    expect(formatOvers(-1)).toBe('—')
  })

  it('converts one-based backend over numbers to standard zero-based delivery notation', () => {
    expect(formatDeliveryNotation({ over: 1, ball: 1 })).toBe('0.1')
    expect(formatDeliveryNotation({ over: 1, ball: 6 })).toBe('0.6')
    expect(formatDeliveryNotation({ over: 2, ball: 1 })).toBe('1.1')
    expect(formatDeliveryNotation({ over: 20, ball: 6 })).toBe('19.6')
    expect(formatDeliveryNotation({ over: 0, ball: 1 })).toBe('—')
    expect(formatDeliveryNotation({ over: 1, ball: 7 })).toBe('—')
  })

  it('calculates chase requirements using legal balls and the simulator 20-over limit', () => {
    const chase = chaseSummary(matchDetailFixtures.get('demo').scoreboard)
    expect(chase).toEqual({ runsRequired: 27, legalBallsRemaining: 21, requiredRunRate: 7.71 })
  })

  it('does not calculate a chase for innings without a live target', () => {
    expect(chaseSummary({ status: 'completed', target: 169, runs: 151, legalBalls: 114 })).toBeNull()
    expect(chaseSummary({ status: 'live', target: null, runs: 20, legalBalls: 12 })).toBeNull()
  })

  it('describes boundaries, wides, no-balls, wickets, and dot balls from delivery fields', () => {
    const events = ballHistoryFixture.balls
    expect(describeDelivery(events[0])).toContain('No ball')
    expect(describeDelivery(events[3])).toContain('Wide')
    expect(describeDelivery(events[2])).toBe('Four')
    expect(describeDelivery(events[5])).toBe('Wicket')
    expect(describeDelivery({ batRuns: 0, extras: 0, runs: 0, isWicket: false, extraType: null })).toBe('Dot ball')
  })

  it('keeps the legal-ball count unchanged for fixture wides and no-balls', () => {
    const events = ballHistoryFixture.balls
    const noBall = events[0]
    const followingLegalBall = events[1]
    const wide = events[3]
    const followingLegalBallAfterWide = events[4]
    expect(noBall.isLegal).toBe(false)
    expect(followingLegalBall.legalBalls).toBe(noBall.legalBalls + 1)
    expect(wide.isLegal).toBe(false)
    expect(followingLegalBallAfterWide.legalBalls).toBe(wide.legalBalls + 1)
    expect(formatDeliveryNotation(noBall)).toBe(formatDeliveryNotation(followingLegalBall))
    expect(formatDeliveryNotation(wide)).toBe(formatDeliveryNotation(followingLegalBallAfterWide))
  })

  it('resets delivery notation for each new innings and simulator cycle', () => {
    const transitionEvents = [
      { cycle: 1, innings: 2, over: 20, ball: 6 },
      { cycle: 2, innings: 1, over: 1, ball: 1 },
      { cycle: 2, innings: 2, over: 1, ball: 1 },
    ]
    expect(transitionEvents.map(formatDeliveryNotation)).toEqual(['19.6', '0.1', '0.1'])
  })
})

