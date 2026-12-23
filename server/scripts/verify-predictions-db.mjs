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
  assert.ok(teams[0].players.length >= 2 && teams[1].players.length >= 1, 'Seeded players are required')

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
  const app = createApp({ prismaProvider: () => prisma, simulatorStarter: async () => false })
  server = createServer(app)
  hub = createWebSocketHub({ server, prismaProvider: () => prisma })
  const origin = await startHttp(server)

  const submit = (fan) => request(app).post(`/api/matches/${matchId}/predictions`)
    .set('Authorization', `Bearer ${fan.token}`)
    .send({ innings: 1, over: 1, bucket: '6-10' })
  const simultaneous = await Promise.all([submit(fans[0]), submit(fans[0])])
  assert.deepEqual(simultaneous.map((response) => response.status).sort(), [201, 409])
  assert.equal((await submit(fans[1])).status, 201)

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

  socket.close()
  console.log('Live prediction DB verification passed: concurrent duplicate prevention, over locking, settlement, history, tied leaderboard, and post-commit WebSocket event.')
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
