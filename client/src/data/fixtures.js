// These objects deliberately mirror the backend GET match, scorecard and ball
// event contracts. They are presentation fixtures, not a second simulator.
const teamIndia = { id: 1, name: 'India', code: 'IND' }
const teamAustralia = { id: 2, name: 'Australia', code: 'AUS' }

const firstInnings = {
  id: 1,
  number: 1,
  status: 'completed',
  battingTeam: teamIndia,
  bowlingTeam: teamAustralia,
  runs: 168,
  wickets: 7,
  legalBalls: 120,
  overs: '20.0',
  runRate: 8.4,
  target: null,
  result: 'India set a target of 169',
  batting: [
    { player: { id: 1, name: 'Rohit Sharma' }, battingOrder: 1, runs: 34, ballsFaced: 22, fours: 4, sixes: 1, dismissals: 1, strikeRate: 154.55 },
    { player: { id: 2, name: 'Shubman Gill' }, battingOrder: 2, runs: 28, ballsFaced: 25, fours: 3, sixes: 0, dismissals: 1, strikeRate: 112 },
    { player: { id: 3, name: 'Virat Kohli' }, battingOrder: 3, runs: 51, ballsFaced: 35, fours: 5, sixes: 2, dismissals: 1, strikeRate: 145.71 },
    { player: { id: 4, name: 'Suryakumar Yadav' }, battingOrder: 4, runs: 26, ballsFaced: 18, fours: 2, sixes: 1, dismissals: 1, strikeRate: 144.44 },
    { player: { id: 5, name: 'Rishabh Pant' }, battingOrder: 5, runs: 14, ballsFaced: 9, fours: 1, sixes: 0, dismissals: 1, strikeRate: 155.56 },
    { player: { id: 6, name: 'Hardik Pandya' }, battingOrder: 6, runs: 8, ballsFaced: 5, fours: 0, sixes: 0, dismissals: 1, strikeRate: 160 },
    { player: { id: 7, name: 'Ravindra Jadeja' }, battingOrder: 7, runs: 3, ballsFaced: 3, fours: 0, sixes: 0, dismissals: 1, strikeRate: 100 },
    { player: { id: 8, name: 'Jasprit Bumrah' }, battingOrder: 8, runs: 0, ballsFaced: 1, fours: 0, sixes: 0, dismissals: 0, strikeRate: 0 },
    { player: { id: 9, name: 'Mohammed Siraj' }, battingOrder: 9, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, dismissals: 0, strikeRate: 0 },
    { player: { id: 10, name: 'Kuldeep Yadav' }, battingOrder: 10, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, dismissals: 0, strikeRate: 0 },
    { player: { id: 11, name: 'Arshdeep Singh' }, battingOrder: 11, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, dismissals: 0, strikeRate: 0 },
  ],
  bowling: [
    { player: { id: 18, name: 'Pat Cummins' }, overs: '4.0', legalBalls: 24, runsConceded: 31, wickets: 2, economy: 7.75 },
    { player: { id: 19, name: 'Mitchell Starc' }, overs: '4.0', legalBalls: 24, runsConceded: 35, wickets: 1, economy: 8.75 },
    { player: { id: 20, name: 'Josh Hazlewood' }, overs: '4.0', legalBalls: 24, runsConceded: 28, wickets: 1, economy: 7 },
    { player: { id: 21, name: 'Adam Zampa' }, overs: '4.0', legalBalls: 24, runsConceded: 39, wickets: 2, economy: 9.75 },
    { player: { id: 16, name: 'Glenn Maxwell' }, overs: '4.0', legalBalls: 24, runsConceded: 35, wickets: 1, economy: 8.75 },
    { player: { id: 17, name: 'Mitchell Marsh' }, overs: '0.0', legalBalls: 0, runsConceded: 0, wickets: 0, economy: 0 },
  ],
}

const secondInnings = {
  id: 2,
  number: 2,
  status: 'live',
  battingTeam: teamAustralia,
  bowlingTeam: teamIndia,
  runs: 142,
  wickets: 5,
  legalBalls: 99,
  overs: '16.3',
  runRate: 8.61,
  target: 169,
  result: null,
  batting: [
    { player: { id: 12, name: 'David Warner' }, battingOrder: 1, runs: 36, ballsFaced: 24, fours: 4, sixes: 1, dismissals: 1, strikeRate: 150 },
    { player: { id: 13, name: 'Travis Head' }, battingOrder: 2, runs: 44, ballsFaced: 30, fours: 5, sixes: 1, dismissals: 1, strikeRate: 146.67 },
    { player: { id: 14, name: 'Steve Smith' }, battingOrder: 3, runs: 29, ballsFaced: 24, fours: 2, sixes: 0, dismissals: 1, strikeRate: 120.83 },
    { player: { id: 15, name: 'Marnus Labuschagne' }, battingOrder: 4, runs: 18, ballsFaced: 15, fours: 1, sixes: 0, dismissals: 1, strikeRate: 120 },
    { player: { id: 16, name: 'Glenn Maxwell' }, battingOrder: 5, runs: 12, ballsFaced: 6, fours: 0, sixes: 1, dismissals: 1, strikeRate: 200 },
    { player: { id: 17, name: 'Mitchell Marsh' }, battingOrder: 6, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, dismissals: 0, strikeRate: 0 },
    { player: { id: 18, name: 'Pat Cummins' }, battingOrder: 7, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, dismissals: 0, strikeRate: 0 },
    { player: { id: 19, name: 'Mitchell Starc' }, battingOrder: 8, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, dismissals: 0, strikeRate: 0 },
    { player: { id: 20, name: 'Josh Hazlewood' }, battingOrder: 9, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, dismissals: 0, strikeRate: 0 },
    { player: { id: 21, name: 'Adam Zampa' }, battingOrder: 10, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, dismissals: 0, strikeRate: 0 },
    { player: { id: 22, name: 'Alex Carey' }, battingOrder: 11, runs: 0, ballsFaced: 0, fours: 0, sixes: 0, dismissals: 0, strikeRate: 0 },
  ],
  bowling: [
    { player: { id: 8, name: 'Jasprit Bumrah' }, overs: '3.3', legalBalls: 21, runsConceded: 21, wickets: 1, economy: 6 },
    { player: { id: 9, name: 'Mohammed Siraj' }, overs: '4.0', legalBalls: 24, runsConceded: 34, wickets: 1, economy: 8.5 },
    { player: { id: 10, name: 'Kuldeep Yadav' }, overs: '4.0', legalBalls: 24, runsConceded: 32, wickets: 1, economy: 8 },
    { player: { id: 11, name: 'Arshdeep Singh' }, overs: '3.0', legalBalls: 18, runsConceded: 28, wickets: 1, economy: 9.33 },
    { player: { id: 7, name: 'Ravindra Jadeja' }, overs: '2.0', legalBalls: 12, runsConceded: 27, wickets: 0, economy: 13.5 },
    { player: { id: 6, name: 'Hardik Pandya' }, overs: '0.0', legalBalls: 0, runsConceded: 0, wickets: 0, economy: 0 },
  ],
}

const demoMatch = {
  id: 'demo',
  status: 'live',
  currentCycle: 1,
  lastSeq: 141,
  createdAt: '2026-12-22T09:00:00.000Z',
  updatedAt: '2026-12-22T12:00:00.000Z',
  teamA: teamIndia,
  teamB: teamAustralia,
  scoreboard: {
    id: 2,
    cycle: 1,
    number: 2,
    status: 'live',
    battingTeam: teamAustralia,
    bowlingTeam: teamIndia,
    runs: 142,
    wickets: 5,
    legalBalls: 99,
    overs: '16.3',
    runRate: 8.61,
    target: 169,
    result: null,
  },
  innings: [
    { ...firstInnings, cycle: 1 },
    { ...secondInnings, cycle: 1 },
  ],
}

const completedMatch = {
  ...demoMatch,
  id: 'demo-classic',
  status: 'completed',
  currentCycle: 1,
  lastSeq: 240,
  createdAt: '2026-12-21T09:00:00.000Z',
  updatedAt: '2026-12-21T18:45:00.000Z',
  scoreboard: {
    id: 4,
    cycle: 1,
    number: 2,
    status: 'completed',
    battingTeam: teamAustralia,
    bowlingTeam: teamIndia,
    runs: 151,
    wickets: 10,
    legalBalls: 114,
    overs: '19.0',
    runRate: 7.95,
    target: 169,
    result: 'India won by 17 runs',
  },
  innings: [
    { ...firstInnings, id: 3, cycle: 1, result: 'India set a target of 169' },
    { ...secondInnings, id: 4, cycle: 1, status: 'completed', runs: 151, wickets: 10, legalBalls: 114, overs: '19.0', runRate: 7.95, result: 'India won by 17 runs' },
  ],
}

function toMatchListItem(match) {
  const listItem = { ...match }
  delete listItem.innings
  return listItem
}

export const matchListFixture = { matches: [toMatchListItem(demoMatch), toMatchListItem(completedMatch)] }
export const matchDetailFixtures = new Map([
  [demoMatch.id, demoMatch],
  [completedMatch.id, completedMatch],
])
const completedBatting = secondInnings.batting.map((row) => {
  const completedTotals = {
    'Mitchell Marsh': { runs: 5, ballsFaced: 7, dismissals: 1, strikeRate: 71.43 },
    'Pat Cummins': { runs: 2, ballsFaced: 3, dismissals: 1, strikeRate: 66.67 },
    'Mitchell Starc': { ballsFaced: 1, dismissals: 1 },
    'Josh Hazlewood': { ballsFaced: 1, dismissals: 1 },
    'Adam Zampa': { ballsFaced: 1, dismissals: 1 },
  }
  return { ...row, ...(completedTotals[row.player.name] ?? {}) }
})
const completedBowling = secondInnings.bowling.map((row) => row.player.name === 'Hardik Pandya'
  ? { ...row, overs: '2.3', legalBalls: 15, runsConceded: 9, economy: 3.6 }
  : row)

completedMatch.innings[1] = { ...completedMatch.innings[1], batting: completedBatting, bowling: completedBowling }

export const scorecardFixtures = new Map([
  [demoMatch.id, { matchId: demoMatch.id, status: 'live', cycle: 1, lastSeq: demoMatch.lastSeq, innings: [firstInnings, secondInnings] }],
  [completedMatch.id, {
    matchId: completedMatch.id,
    status: 'completed',
    cycle: 1,
    lastSeq: completedMatch.lastSeq,
    innings: completedMatch.innings.map((innings) => {
      const scorecardInnings = { ...innings }
      delete scorecardInnings.cycle
      return scorecardInnings
    }),
  }],
])

function ball(seq, over, ballNumber, values) {
  return {
    type: 'ball',
    matchId: 'demo',
    seq,
    cycle: 1,
    innings: 2,
    over,
    ball: ballNumber,
    batsman: { id: 14, name: 'Steve Smith' },
    nonStriker: { id: 13, name: 'Travis Head' },
    bowler: { id: 8, name: 'Jasprit Bumrah' },
    batRuns: values.batRuns,
    extras: values.extras,
    extraType: values.extraType ?? null,
    runs: values.batRuns + values.extras,
    isLegal: values.isLegal,
    isWicket: Boolean(values.isWicket),
    totalRuns: values.totalRuns,
    totalWickets: values.totalWickets,
    legalBalls: values.legalBalls,
    committedAt: `2026-12-22T12:00:${String(seq % 60).padStart(2, '0')}.000Z`,
  }
}

export const ballHistoryFixture = {
  balls: [
    ball(136, 16, 6, { batRuns: 0, extras: 1, extraType: 'no_ball', isLegal: false, totalRuns: 136, totalWickets: 4, legalBalls: 95 }),
    ball(137, 16, 6, { batRuns: 1, extras: 0, isLegal: true, totalRuns: 137, totalWickets: 4, legalBalls: 96 }),
    ball(138, 17, 1, { batRuns: 4, extras: 0, isLegal: true, totalRuns: 141, totalWickets: 4, legalBalls: 97 }),
    ball(139, 17, 2, { batRuns: 0, extras: 1, extraType: 'wide', isLegal: false, totalRuns: 142, totalWickets: 4, legalBalls: 97 }),
    ball(140, 17, 2, { batRuns: 0, extras: 0, isLegal: true, totalRuns: 142, totalWickets: 4, legalBalls: 98 }),
    ball(141, 17, 3, { batRuns: 0, extras: 0, isLegal: true, isWicket: true, totalRuns: 142, totalWickets: 5, legalBalls: 99 }),
  ],
}

