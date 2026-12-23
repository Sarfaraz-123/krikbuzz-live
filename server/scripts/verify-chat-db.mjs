import 'dotenv/config'
import { randomUUID } from 'node:crypto'
import argon2 from 'argon2'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { disconnectPrisma, getPrismaClient } from '../src/db/client.js'

if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET must be configured for live chat verification')

const prisma = getPrismaClient()
const testTag = `phase37-${randomUUID()}`
const userIds = []
const events = []
const checks = []
const fanPassword = `temporary-${randomUUID()}`
const fanEmail = `${testTag}-FAN@example.test`
let currentStep = 'setup'

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function tokenFor(user) {
  return jwt.sign({ sub: String(user.id) }, process.env.JWT_SECRET, { expiresIn: '5m' })
}

try {
  currentStep = 'database preflight'
  await prisma.$connect()
  const match = await prisma.match.findUnique({ where: { id: 'demo' }, select: { id: true } })
  assert(match?.id === 'demo', 'The existing demo match is unavailable')

  const admin = await prisma.user.create({
    data: { email: `${testTag}-admin@example.test`, name: 'Temporary Phase 3.7 Admin', passwordHash: 'verification-only', role: 'admin' },
    select: { id: true, name: true, role: true },
  })
  userIds.push(admin.id)

  const app = createApp({
    prismaProvider: () => prisma,
    simulatorStarter: () => false,
    matchEventPublisher: (event) => events.push(event),
    chatModerator: async () => ({ decision: 'review', reason: 'test_manual_queue' }),
  })
  const adminToken = tokenFor(admin)

  currentStep = 'email validation and signup'
  const invalidEmail = await request(app).post('/api/auth/signup').send({
    email: 'not-an-email', name: 'Temporary Fan', password: fanPassword,
  })
  assert(invalidEmail.status === 400, 'Malformed email was accepted')
  const signedUp = await request(app).post('/api/auth/signup').send({
    email: fanEmail, name: 'Temporary Phase 3.7 Fan', password: fanPassword,
  })
  assert(signedUp.status === 201 && Number.isSafeInteger(signedUp.body.user?.id), 'Mixed-case email signup failed')
  userIds.push(signedUp.body.user.id)
  const fan = await prisma.user.findUnique({ where: { id: signedUp.body.user.id }, select: { id: true, email: true, passwordHash: true } })
  assert(fan?.email === fanEmail.toLowerCase(), 'Email was not normalized before persistence')
  assert(await argon2.verify(fan.passwordHash, fanPassword), 'Signup password was not stored as a valid Argon2id hash')
  const duplicateEmail = await request(app).post('/api/auth/signup').send({
    email: fanEmail.toUpperCase(), name: 'Duplicate Temporary Fan', password: fanPassword,
  })
  assert(duplicateEmail.status === 409, 'Case-insensitive duplicate email did not return HTTP 409')
  const caseInsensitiveLogin = await request(app).post('/api/auth/login').send({ email: fanEmail.toUpperCase(), password: fanPassword })
  assert(caseInsensitiveLogin.status === 200, 'Login did not normalize the email case')
  const fanToken = signedUp.body.token
  checks.push('live email validation, normalization, password hashing, case-insensitive conflict, and login')

  currentStep = 'chat authorization and validation'
  const unauthenticated = await request(app).post('/api/matches/demo/chat').send({ text: 'unauthorized test' })
  assert(unauthenticated.status === 401, 'Unauthenticated chat submission was not rejected')
  const adminFanPost = await request(app).post('/api/matches/demo/chat')
    .set('Authorization', `Bearer ${adminToken}`).send({ text: 'admin cannot post as a fan' })
  assert(adminFanPost.status === 403, 'Admin was allowed to submit a fan message')
  const empty = await request(app).post('/api/matches/demo/chat')
    .set('Authorization', `Bearer ${fanToken}`).send({ text: '   ' })
  assert(empty.status === 400, 'Whitespace-only chat content was accepted')
  checks.push('auth and validation')

  currentStep = 'pending persistence and rate limit'
  const postedIds = []
  for (let index = 0; index < 5; index += 1) {
    const response = await request(app).post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`).send({ text: `Temporary moderation check ${index + 1}` })
    assert(response.status === 201 && response.body.message?.moderationStatus === 'pending', 'Fan message was not stored as pending')
    postedIds.push(response.body.message.id)
  }
  const rateLimited = await request(app).post('/api/matches/demo/chat')
    .set('Authorization', `Bearer ${fanToken}`).send({ text: 'Temporary rate-limit check' })
  assert(rateLimited.status === 429 && rateLimited.headers['retry-after'], 'Sixth message did not receive a rate-limit response')
  assert(events.length === 0, 'Pending chat was broadcast before moderation')

  const hidden = await request(app).get('/api/matches/demo/chat?afterId=0&limit=100')
  assert(hidden.status === 200 && !hidden.body.messages.some((message) => postedIds.includes(message.id)), 'Pending messages leaked into public chat')
  const fanQueue = await request(app).get('/api/matches/demo/chat/moderation')
    .set('Authorization', `Bearer ${fanToken}`)
  assert(fanQueue.status === 403, 'Fan was allowed to read the moderation queue')
  const queue = await request(app).get('/api/matches/demo/chat/moderation?limit=100')
    .set('Authorization', `Bearer ${adminToken}`)
  assert(queue.status === 200 && postedIds.every((id) => queue.body.messages.some((message) => message.id === id)), 'Admin queue omitted pending test messages')
  checks.push('live pending persistence, public filtering, and per-user rate limit')

  currentStep = 'admin moderation and public visibility'
  const approved = await request(app).patch(`/api/matches/demo/chat/${postedIds[0]}/moderation`)
    .set('Authorization', `Bearer ${adminToken}`).send({ action: 'approve' })
  assert(approved.status === 200 && approved.body.message.moderationStatus === 'approved', 'Admin approval failed')
  assert(events.length === 1 && events[0].type === 'chat_message' && events[0].message.moderationStatus === 'approved', 'Approved message was not published after persistence')
  const publicHistory = await request(app).get('/api/matches/demo/chat?afterId=0&limit=100')
  assert(publicHistory.status === 200 && publicHistory.body.messages.some((message) => message.id === postedIds[0]), 'Approved message is absent from public chat')

  const rejected = await request(app).patch(`/api/matches/demo/chat/${postedIds[1]}/moderation`)
    .set('Authorization', `Bearer ${adminToken}`).send({ action: 'reject' })
  assert(rejected.status === 200 && rejected.body.message.moderationStatus === 'rejected', 'Admin rejection failed')
  assert(events.length === 1, 'Rejected message was broadcast')
  const repeatApprove = await request(app).patch(`/api/matches/demo/chat/${postedIds[0]}/moderation`)
    .set('Authorization', `Bearer ${adminToken}`).send({ action: 'approve' })
  assert(repeatApprove.status === 200 && events.length === 1, 'Repeated approval broadcast a duplicate event')
  checks.push('live admin approve/reject, public visibility, and post-commit broadcast')

  console.log(JSON.stringify({ result: 'passed', matchId: 'demo', temporaryUsers: userIds.length, temporaryMessages: postedIds.length, checks }))
} catch (error) {
  console.error(`Live chat verification failed at ${currentStep}: ${error?.name || 'Error'}${typeof error?.code === 'string' ? ` code=${error.code}` : ''}`)
  process.exitCode = 1
} finally {
  try {
    if (userIds.length) {
      await prisma.message.deleteMany({ where: { userId: { in: userIds } } })
      await prisma.user.deleteMany({ where: { id: { in: userIds } } })
    }
  } catch (error) {
    console.error(`Temporary chat verification cleanup failed: ${error?.name || 'Error'}${typeof error?.code === 'string' ? ` code=${error.code}` : ''}`)
    process.exitCode = 1
  }
  await disconnectPrisma()
}
