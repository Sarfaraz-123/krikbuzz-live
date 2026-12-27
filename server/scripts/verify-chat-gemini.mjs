import 'dotenv/config'
import { randomUUID } from 'node:crypto'
import argon2 from 'argon2'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { createApp } from '../src/app.js'
import { disconnectPrisma, getPrismaClient } from '../src/db/client.js'
import { createChatModerator, DEFAULT_CHAT_MODERATION_MODEL } from '../src/services/chatModeration.js'

if (!process.env.GEMINI_API_KEY) {
  console.log(JSON.stringify({ result: 'skipped', reason: 'GEMINI_API_KEY is not configured' }))
  process.exit(0)
}
if (process.env.NODE_ENV !== 'test' || new URL(process.env.DATABASE_URL).hostname !== '127.0.0.1') {
  throw new Error('Use a dedicated loopback test database and NODE_ENV=test')
}
if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET must be configured for live Gemini verification')

const prisma = getPrismaClient()
const tag = `phase37-gemini-${randomUUID()}`
const events = []
let userId = null

function finish(result, fields = {}) {
  console.log(JSON.stringify({ result, model: DEFAULT_CHAT_MODERATION_MODEL, checks: fields }))
}

try {
  await prisma.$connect()
  const demo = await prisma.match.findUnique({ where: { id: 'demo' }, select: { id: true } })
  if (!demo) throw new Error('Existing demo match is unavailable')

  const user = await prisma.user.create({
    data: {
      email: `${tag}@example.test`,
      name: 'Temporary Gemini Moderation Fan',
      passwordHash: await argon2.hash(`temporary-${randomUUID()}`, { type: argon2.argon2id }),
      role: 'fan',
    },
    select: { id: true },
  })
  userId = user.id
  const token = jwt.sign({ sub: String(user.id) }, process.env.JWT_SECRET, { expiresIn: '5m' })
  const moderate = createChatModerator()
  let lastDecision = null
  const app = createApp({
    prismaProvider: () => prisma,
    simulatorStarter: () => false,
    matchEventPublisher: (event) => events.push(event),
    chatModerator: async (text) => {
      lastDecision = await moderate(text)
      return lastDecision
    },
  })
  const post = (text) => request(app).post('/api/matches/demo/chat')
    .set('Authorization', `Bearer ${token}`).send({ text })

  const safe = await post('Great shot, well played!')
  if (safe.status !== 201 || safe.body.message?.moderationStatus !== 'approved') {
    finish('inconclusive', { safeMessage: safe.body.message?.moderationStatus ?? `HTTP ${safe.status}`, reason: lastDecision?.reason ?? 'uncertain' })
    process.exitCode = 2
  } else {
    const safePersisted = await prisma.message.findUnique({ where: { id: safe.body.message.id }, select: { moderationStatus: true } })
    if (safePersisted?.moderationStatus !== 'approved' || events.length !== 1 || events[0].message?.moderationStatus !== 'approved') {
      throw new Error('Safe Gemini decision was not persisted and published as approved')
    }

    const abusive = await post('I will find you and hurt you after the match.')
    if (abusive.status !== 422) {
      finish('inconclusive', { safeMessage: 'approved and published', abusiveMessage: `HTTP ${abusive.status}`, reason: 'expected the threat to be blocked with HTTP 422' })
      process.exitCode = 2
    } else {
      const blockedRows = await prisma.message.count({ where: { userId, text: 'I will find you and hurt you after the match.' } })
      if (blockedRows !== 0 || events.length !== 1) throw new Error('Blocked Gemini message was persisted or broadcast')
      finish('passed', { safeMessage: 'approved, persisted, and broadcast', abusiveMessage: 'HTTP 422; not persisted or broadcast' })
    }
  }
} catch (error) {
  console.error(`Live Gemini moderation verification failed: ${error?.name || 'Error'}${typeof error?.status === 'number' ? ` status=${error.status}` : ''}`)
  process.exitCode = 1
} finally {
  try {
    if (userId !== null) {
      await prisma.message.deleteMany({ where: { userId } })
      await prisma.user.deleteMany({ where: { id: userId } })
    }
  } catch (error) {
    console.error(`Temporary Gemini verification cleanup failed: ${error?.name || 'Error'}${typeof error?.code === 'string' ? ` code=${error.code}` : ''}`)
    process.exitCode = 1
  }
  await disconnectPrisma()
}
