import 'dotenv/config'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import jwt from 'jsonwebtoken'
import WebSocket from 'ws'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { disconnectPrisma, getPrismaClient } from '../src/db/client.js'
import { createWebSocketHub } from '../src/services/websocketHub.js'
import { publishBall, publishMatchEvent } from '../src/services/ballBus.js'
import { serializeBallEvent } from '../src/services/ballEvent.js'
import { settleOverPredictions } from '../src/services/predictions.js'

if (process.env.RUN_PREDICTIONS_DB_VERIFY !== '1') {
  throw new Error('Set RUN_PREDICTIONS_DB_VERIFY=1 to run this controlled live database check.')
}
if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is required for the live prediction verification.')

const prisma = getPrismaClient()
const suffix = randomUUID()
const matchId = `prediction-check-${suffix}`
const userIds = []
let server
let hub
let databaseConnected = false
let matchCreated = false

function messageQueue(socket) {
  const queue = []
  const waiters = []
  socket.on('message', (raw) => {
    const message = JSON.parse(raw.toString())
    const waiter = waiters.shift()
    if (waiter) waiter.resolve(message)
    else queue.push(message)
  })
  socket.on('error', () => {})
  return () => {
    if (queue.length) return Promise.resolve(queue.shift())
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((waiter) => waiter.resolve === resolve)
        if (index >= 0) waiters.splice(index, 1)
        reject(new Error('Timed out waiting for the test WebSocket message'))
      }, 5_000)
      waiters.push({ resolve: (value) => { clearTimeout(timer); resolve(value) } })
    })
  }
}

async function startHttp(serverInstance) {
  await new Promise((resolve, reject) => {
    serverInstance.once('error', reject)
    serverInstance.listen(0, '127.0.0.1', resolve)
  })
  return `http://127.0.0.1:${serverInstance.address().port}`
}

async function createFan(index) {
  const user = await prisma.user.create({
    data: {
      email: `prediction-check-${suffix}-${index}@example.invalid`,
      name: `Prediction Check ${index}`,
      passwordHash: 'verification-only-not-an-auth-password-hash',
      role: 'fan',
    },
  })
  userIds.push(user.id)
  return { user, token: jwt.sign({ sub: String(user.id) }, process.env.JWT_SECRET, { expiresIn: '5m' }) }
}

try {
  await prisma.$connect()
  databaseConnected = true
  const teams = await prisma.team.findMany({
    take: 2,
    orderBy: { id: 'asc' },
    include: { players: { orderBy: { battingOrder: 'asc' }, take: 2 } },
  })
  assert.equal(teams.length, 2, 'Two seeded teams are required')
  assert.ok(teams[0].players.length >= 2 && teams[1].players.length >= 2, 'Two players per seeded team are required')

  const match = await prisma.match.create({
    data: { id: matchId, teamAId: teams[0].id, teamBId: teams[1].id, status: 'live', currentCycle: 1, lastSeq: 0 },
  })
  matchCreated = true
  const innings = await prisma.innings.create({
    data: { matchId, cycle: 1, number: 1, battingTeamId: teams[0].id, status: 'live' },
  })
  await prisma.match.update({
    where: { id: matchId },
    data: { simulatorState: {
      cycle: 1, inningsNumber: 1, inningsId: innings.id, battingTeamId: teams[0].id,
      bowlingTeamId: teams[1].id, target: null, runs: 0, wickets: 0, legalBalls: 0,
      strikerId: teams[0].players[0].id, nonStrikerId: teams[0].players[1].id,
      bowlerId: teams[1].players[0].id,
    } },
  })

  const fans = await Promise.all([createFan(1), createFan(2), createFan(3)])
  const app = createApp({
    prismaProvider: () => prisma,
    simulatorStarter: async () => false,
    chatModerator: async () => ({ decision: 'review', reason: 'verification_manual_queue' }),
  })
  server = createServer(app)
  hub = createWebSocketHub({ server, prismaProvider: () => prisma })
  const origin = await startHttp(server)

  const submit = (fan, innings = 1, over = 1, bucket = '6-10') => request(app).post(`/api/matches/${matchId}/predictions`)
    .set('Authorization', `Bearer ${fan.token}`)
    .send({ innings, over, bucket })
  const simultaneous = await Promise.all([submit(fans[0]), submit(fans[0])])
  assert.deepEqual(simultaneous.map((response) => response.status).sort(), [201, 409])
  assert.equal((await submit(fans[1])).status, 201)
  const sharedSignup = await request(app).post('/api/auth/signup').send({
    email: `prediction-check-shared-${suffix}@example.invalid`,
    name: 'Prediction and Chat Session',
    password: `temporary-${suffix}`,
  })
  assert.equal(sharedSignup.status, 201, 'Shared fan account signup must succeed')
  userIds.push(sharedSignup.body.user.id)
  const sharedFan = { user: sharedSignup.body.user, token: sharedSignup.body.token }

  const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/ws?matchId=${matchId}&since=0`)
  const nextSocketMessage = messageQueue(socket)
  await new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  assert.equal((await nextSocketMessage()).type, 'subscribed')
  assert.equal((await nextSocketMessage()).type, 'sync_complete')

  const scoreboardState = { seq: 0, legalBalls: 0, runs: 0 }
  const committed = await prisma.$transaction(async (tx) => {
    const created = []
    const addBall = async (seq, { legal, runs, extraType = null } = {}) => {
      if (legal) scoreboardState.legalBalls += 1
      scoreboardState.runs += runs
      const data = {
        matchId, seq, cycle: 1, inningsId: innings.id, overNumber: 1,
        ballNumber: legal ? scoreboardState.legalBalls : scoreboardState.legalBalls + 1,
        strikerId: teams[0].players[0].id, nonStrikerId: teams[0].players[1].id,
        bowlerId: teams[1].players[0].id, batRuns: legal ? runs : 0,
        extras: legal ? 0 : runs, extraType, isLegal: legal, isWicket: false,
        inningsRuns: scoreboardState.runs, inningsWickets: 0, legalBalls: scoreboardState.legalBalls,
      }
      const row = await tx.ball.create({ data })
      created.push(serializeBallEvent({
        ...row,
        striker: { id: data.strikerId, name: teams[0].players[0].name },
        nonStriker: { id: data.nonStrikerId, name: teams[0].players[1].name },
        bowler: { id: data.bowlerId, name: teams[1].players[0].name },
      }, 1))
    }

    await addBall(1, { legal: false, runs: 1, extraType: 'wide' })
    await tx.innings.update({ where: { id: innings.id }, data: { runs: 1 } })
    await tx.match.update({ where: { id: matchId }, data: { lastSeq: 1 } })
    return { created }
  })
  scoreboardState.seq = 1
  const locked = await submit(fans[2])
  assert.equal(locked.status, 409, 'An illegal first delivery must lock that over for a fan without a prior prediction')

  const final = await prisma.$transaction(async (tx) => {
    const created = []
    for (let legalBall = 1; legalBall <= 6; legalBall += 1) {
      scoreboardState.legalBalls = legalBall
      scoreboardState.runs = legalBall + 1
      const data = {
        matchId, seq: legalBall + 1, cycle: 1, inningsId: innings.id, overNumber: 1,
        ballNumber: legalBall, strikerId: teams[0].players[0].id,
        nonStrikerId: teams[0].players[1].id, bowlerId: teams[1].players[0].id,
        batRuns: 1, extras: 0, extraType: null, isLegal: true, isWicket: false,
        inningsRuns: scoreboardState.runs, inningsWickets: 0, legalBalls: legalBall,
      }
      const row = await tx.ball.create({ data })
      created.push(serializeBallEvent({
        ...row,
        striker: { id: data.strikerId, name: teams[0].players[0].name },
        nonStriker: { id: data.nonStrikerId, name: teams[0].players[1].name },
        bowler: { id: data.bowlerId, name: teams[1].players[0].name },
      }, 1))
    }
    await tx.innings.update({ where: { id: innings.id }, data: { runs: 7, legalBalls: 6 } })
    await tx.match.update({ where: { id: matchId }, data: { lastSeq: 7 } })
    const settlement = await settleOverPredictions(tx, {
      matchId, inningsId: innings.id, cycle: 1, innings: 1, overNumber: 1,
    })
    return { created, settlement }
  })
  scoreboardState.seq = 7

  assert.equal(final.settlement.settledCount, 2)
  assert.equal(final.settlement.leaderboard.leaderboard.length, 2)
  assert.deepEqual(final.settlement.leaderboard.leaderboard.map((row) => row.rank), [1, 1])

  for (const event of [...committed.created, ...final.created]) publishBall(event)
  publishMatchEvent({ ...final.settlement.leaderboard, lastSeq: 7 })
  const received = []
  for (let index = 0; index < 8; index += 1) received.push(await nextSocketMessage())
  assert.deepEqual(received.filter((message) => message.type === 'ball').map((message) => message.seq), [1, 2, 3, 4, 5, 6, 7])
  assert.equal(received.at(-1).type, 'leaderboard_update')

  const historyA = await request(app).get(`/api/matches/${matchId}/predictions`)
    .set('Authorization', `Bearer ${fans[0].token}`)
  const historyB = await request(app).get(`/api/matches/${matchId}/predictions`)
    .set('Authorization', `Bearer ${fans[1].token}`)
  const leaderboard = await request(app).get(`/api/matches/${matchId}/leaderboard`)
  assert.deepEqual([historyA.status, historyB.status, leaderboard.status], [200, 200, 200])
  assert.equal(historyA.body.predictions[0].actual.bucket, '6-10')
  assert.equal(historyA.body.predictions[0].points, 10)
  assert.equal(historyB.body.predictions[0].status, 'settled')
  assert.deepEqual(leaderboard.body.leaderboard.map((row) => row.rank), [1, 1])

  async function startInnings({ cycle, number, battingTeam, bowlingTeam, players, previousInnings = null }) {
    if (previousInnings) {
      await prisma.innings.update({ where: { id: previousInnings.id }, data: { status: 'completed' } })
    }
    const nextInnings = await prisma.innings.create({
      data: { matchId, cycle, number, battingTeamId: battingTeam.id, status: 'live' },
    })
    await prisma.match.update({
      where: { id: matchId },
      data: {
        currentCycle: cycle,
        lastSeq: scoreboardState.seq,
        status: 'live',
        simulatorState: {
          cycle, inningsNumber: number, inningsId: nextInnings.id,
          battingTeamId: battingTeam.id, bowlingTeamId: bowlingTeam.id,
          target: null, runs: 0, wickets: 0, legalBalls: 0,
          strikerId: players[0].id, nonStrikerId: players[1].id,
          bowlerId: bowlingTeam.players[0].id,
        },
      },
    })
    return nextInnings
  }

  async function playOver({ innings: currentInnings, cycle, number, battingTeam, bowlingTeam, runsPerBall }) {
    const fromSeq = scoreboardState.seq
    const finalRuns = runsPerBall.reduce((sum, runs) => sum + runs, 0)
    const settled = await prisma.$transaction(async (tx) => {
      const created = []
      let inningsRuns = 0
      for (let index = 0; index < runsPerBall.length; index += 1) {
        const runs = runsPerBall[index]
        inningsRuns += runs
        const data = {
          matchId, seq: fromSeq + index + 1, cycle, inningsId: currentInnings.id,
          overNumber: 1, ballNumber: index + 1,
          strikerId: battingTeam.players[0].id, nonStrikerId: battingTeam.players[1].id,
          bowlerId: bowlingTeam.players[0].id, batRuns: runs, extras: 0,
          extraType: null, isLegal: true, isWicket: false,
          inningsRuns, inningsWickets: 0, legalBalls: index + 1,
        }
        const row = await tx.ball.create({ data })
        created.push(serializeBallEvent({
          ...row,
          striker: { id: data.strikerId, name: battingTeam.players[0].name },
          nonStriker: { id: data.nonStrikerId, name: battingTeam.players[1].name },
          bowler: { id: data.bowlerId, name: bowlingTeam.players[0].name },
        }, cycle))
      }
      await tx.innings.update({ where: { id: currentInnings.id }, data: { runs: finalRuns, legalBalls: runsPerBall.length } })
      const lastSeq = fromSeq + runsPerBall.length
      await tx.match.update({ where: { id: matchId }, data: { lastSeq } })
      const settlement = await settleOverPredictions(tx, {
        matchId, inningsId: currentInnings.id, cycle, innings: number, overNumber: 1,
      })
      return { created, settlement, lastSeq }
    })
    scoreboardState.seq = settled.lastSeq
    for (const ballEvent of settled.created) publishBall(ballEvent)
    publishMatchEvent({ ...settled.settlement.leaderboard, lastSeq: settled.lastSeq })
    const frames = []
    for (let index = 0; index < settled.created.length + 1; index += 1) frames.push(await nextSocketMessage())
    assert.deepEqual(frames.filter((frame) => frame.type === 'ball').map((frame) => frame.seq),
      settled.created.map((ballEvent) => ballEvent.seq))
    assert.equal(frames.at(-1).type, 'leaderboard_update')
    assert.equal(frames.at(-1).cycle, cycle)
    assert.equal(frames.at(-1).innings, number)
    return settled
  }

  const secondInnings = await startInnings({
    cycle: 1, number: 2, battingTeam: teams[1], bowlingTeam: teams[0], players: teams[1].players,
    previousInnings: innings,
  })
  assert.equal((await submit(fans[0], 2, 1, '0-5')).status, 201, 'Prediction should open for the second innings')
  assert.equal((await submit(sharedFan, 2, 1, '0-5')).status, 201, 'The signed-in fan session should also work for predictions')
  const sharedChat = await request(app).post(`/api/matches/${matchId}/chat`)
    .set('Authorization', `Bearer ${sharedFan.token}`)
    .send({ text: 'Temporary shared-session chat check' })
  assert.equal(sharedChat.status, 201, 'The same fan token should work for chat')
  assert.equal(sharedChat.body.message.moderationStatus, 'pending', 'The controlled verifier must keep chat private')
  const publicChat = await request(app).get(`/api/matches/${matchId}/chat?afterId=0&limit=100`)
  assert.equal(publicChat.status, 200)
  assert.equal(publicChat.body.messages.some((message) => message.id === sharedChat.body.message.id), false,
    'Pending shared-session chat must not appear publicly')
  const secondInningsSettlement = await playOver({
    innings: secondInnings, cycle: 1, number: 2, battingTeam: teams[1], bowlingTeam: teams[0], runsPerBall: [2, 2, 2, 2, 2, 2],
  })
  assert.equal(secondInningsSettlement.settlement.settledCount, 2)
  assert.equal(secondInningsSettlement.settlement.leaderboard.cycle, 1)
  assert.equal(secondInningsSettlement.settlement.leaderboard.innings, 2)

  const nextCycleInnings = await startInnings({
    cycle: 2, number: 1, battingTeam: teams[0], bowlingTeam: teams[1], players: teams[0].players,
    previousInnings: secondInnings,
  })
  assert.equal((await submit(fans[0], 1, 1, '11+')).status, 201, 'Prediction history must remain usable after a cycle transition')
  assert.equal((await submit(sharedFan, 1, 1, '11+')).status, 201, 'The shared fan session should remain usable after a cycle transition')
  const nextCycleSettlement = await playOver({
    innings: nextCycleInnings, cycle: 2, number: 1, battingTeam: teams[0], bowlingTeam: teams[1], runsPerBall: [3, 3, 3, 3, 3, 3],
  })
  assert.equal(nextCycleSettlement.settlement.settledCount, 2)

  const historyAcrossCycles = await request(app).get(`/api/matches/${matchId}/predictions`)
    .set('Authorization', `Bearer ${fans[0].token}`)
  const sharedHistoryAcrossCycles = await request(app).get(`/api/matches/${matchId}/predictions`)
    .set('Authorization', `Bearer ${sharedFan.token}`)
  const leaderboardAcrossCycles = await request(app).get(`/api/matches/${matchId}/leaderboard`)
  assert.equal(historyAcrossCycles.status, 200)
  assert.equal(sharedHistoryAcrossCycles.status, 200)
  assert.deepEqual(historyAcrossCycles.body.predictions.map((prediction) => `${prediction.cycle}:${prediction.innings}`).sort(), ['1:1', '1:2', '2:1'])
  assert.deepEqual(sharedHistoryAcrossCycles.body.predictions.map((prediction) => `${prediction.cycle}:${prediction.innings}`).sort(), ['1:2', '2:1'])
  assert.deepEqual(historyAcrossCycles.body.predictions.map((prediction) => prediction.status), ['settled', 'settled', 'settled'])
  assert.equal(historyAcrossCycles.body.predictions.find((prediction) => prediction.cycle === 2)?.points, 10)
  assert.equal(leaderboardAcrossCycles.status, 200)
  assert.equal(leaderboardAcrossCycles.body.leaderboard.find((entry) => entry.user.id === fans[0].user.id)?.points, 20)
  assert.equal(leaderboardAcrossCycles.body.leaderboard.find((entry) => entry.user.id === sharedFan.user.id)?.points, 10)

  socket.close()
  console.log('Live Day 3 DB verification passed: one signed-in fan token worked for predictions and chat; pending chat stayed private; concurrent duplicate prevention and illegal-ball locking held; settlement/history and realtime leaderboard updates remained correct across innings and cycles.')
} finally {
  if (hub) await hub.close()
  if (server?.listening) await new Promise((resolve) => server.close(resolve))
  if (databaseConnected) {
    const removedMatch = await prisma.match.deleteMany({ where: { id: matchId } })
    const removedUsers = userIds.length
      ? await prisma.user.deleteMany({ where: { id: { in: userIds } } })
      : { count: 0 }
    assert.equal(removedMatch.count, matchCreated ? 1 : 0)
    assert.equal(removedUsers.count, userIds.length)
    console.log(`Temporary verification rows removed: one match and ${removedUsers.count} users.`)
    await disconnectPrisma()
  }
}
