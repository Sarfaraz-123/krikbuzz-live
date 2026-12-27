import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'
import { createChatRateLimiter } from '../src/services/chatRateLimit.js'

const testSecret = 'chat-test-secret-long-enough-for-a-test-only-token'
const fan = { id: 7, email: 'fan@example.test', name: 'Krik Fan', role: 'fan' }
const admin = { id: 8, email: 'admin@example.test', name: 'Match Admin', role: 'admin' }
const stamp = new Date('2026-12-24T06:00:00.000Z')

afterEach(() => vi.unstubAllEnvs())

function makeApp({
  rows = [], match = { id: 'demo' }, createMessage, chatRateLimiter,
  chatModerator = async () => ({ decision: 'review', reason: 'test_manual_queue' }),
} = {}) {
  vi.stubEnv('JWT_SECRET', testSecret)
  const prisma = {
    match: { findUnique: vi.fn().mockImplementation(({ where }) => Promise.resolve(where.id === 'demo' ? match : null)) },
    user: { findUnique: vi.fn().mockImplementation(({ where }) => Promise.resolve(where.id === fan.id ? fan : admin)) },
    message: {
      findMany: vi.fn().mockResolvedValue(rows),
      create: vi.fn(createMessage ?? (async ({ data }) => ({
        id: 9, matchId: data.matchId, text: data.text, moderationStatus: data.moderationStatus,
        createdAt: stamp, user: { id: fan.id, name: fan.name },
      }))),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      findUnique: vi.fn().mockResolvedValue(null),
    },
  }
  const publisher = vi.fn()
  const app = createApp({ prismaProvider: () => prisma, simulatorStarter: vi.fn(), matchEventPublisher: publisher, chatRateLimiter, chatModerator })
  const tokenFor = (user) => jwt.sign({ sub: String(user.id) }, testSecret)
  return { app, prisma, publisher, token: tokenFor(fan), fanToken: tokenFor(fan), adminToken: tokenFor(admin) }
}

describe('match chat APIs', () => {
  it('permits the idempotency header in browser preflight and exposes Retry-After', async () => {
    const { app } = makeApp()
    const res = await request(app).options('/api/matches/demo/chat')
      .set('Origin', 'https://fan.example.test')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type,idempotency-key').expect(204)
    expect(res.headers['access-control-allow-headers']).toContain('idempotency-key')
    expect(res.headers['access-control-expose-headers']).toContain('Retry-After')
  })

  it('bounds message IDs and cursors to PostgreSQL integers before a message query', async () => {
    const { app, prisma, adminToken } = makeApp()
    for (const key of ['beforeId', 'afterId']) {
      await request(app).get('/api/matches/demo/chat?' + key + '=2147483648').expect(400)
    }
    await request(app).patch('/api/matches/demo/chat/2147483648/moderation')
      .set('Authorization', 'Bearer ' + adminToken).send({ action: 'approve' }).expect(400)
    expect(prisma.message.findMany).not.toHaveBeenCalled()
    expect(prisma.message.updateMany).not.toHaveBeenCalled()
  })

  it('returns only approved public history in chronological order', async () => {
    const rows = [
      { id: 12, matchId: 'demo', text: 'third', moderationStatus: 'approved', createdAt: stamp, user: fan },
      { id: 11, matchId: 'demo', text: 'second', moderationStatus: 'approved', createdAt: stamp, user: fan },
      { id: 10, matchId: 'demo', text: 'oldest selected', moderationStatus: 'approved', createdAt: stamp, user: fan },
    ]
    const { app, prisma } = makeApp({ rows })
    const response = await request(app).get('/api/matches/demo/chat?limit=2')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ matchId: 'demo', hasMore: true, nextBeforeId: 11, nextAfterId: null })
    expect(response.body.messages.map(({ id }) => id)).toEqual([11, 12])
    expect(response.body.messages.every(({ moderationStatus }) => moderationStatus === 'approved')).toBe(true)
    expect(prisma.message.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { matchId: 'demo', moderationStatus: 'approved' }, orderBy: { id: 'desc' }, take: 3,
    }))
  })

  it('paginates older and missed approved messages using independent cursors', async () => {
    const older = { id: 7, matchId: 'demo', text: 'older', moderationStatus: 'approved', createdAt: stamp, user: fan }
    const { app, prisma } = makeApp({ rows: [older] })
    const olderResponse = await request(app).get('/api/matches/demo/chat?beforeId=8&limit=1')
    expect(olderResponse.status).toBe(200)
    expect(olderResponse.body.messages[0]).toMatchObject({ id: 7, moderationStatus: 'approved' })
    expect(prisma.message.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { lt: 8 } }) }))

    const missed = { ...older, id: 9, text: 'missed while reconnecting' }
    prisma.message.findMany.mockResolvedValueOnce([missed])
    const afterResponse = await request(app).get('/api/matches/demo/chat?afterId=8&limit=1')
    expect(afterResponse.status).toBe(200)
    expect(afterResponse.body.messages.map(({ id }) => id)).toEqual([9])
    expect(prisma.message.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { gt: 8 } }), orderBy: { id: 'asc' } }))
  })

  it('validates cursors, limits, message IDs, and known match IDs', async () => {
    const { app, adminToken } = makeApp()
    expect((await request(app).get('/api/matches/demo/chat?limit=101')).status).toBe(400)
    expect((await request(app).get('/api/matches/demo/chat?beforeId=4&afterId=5')).status).toBe(400)
    expect((await request(app).get('/api/matches/missing/chat')).status).toBe(404)
    expect((await request(app).patch('/api/matches/demo/chat/invalid/moderation').set('Authorization', `Bearer ${adminToken}`).send({ action: 'approve' })).status).toBe(400)
  })

  it('requires a fan and rejects empty, whitespace-only, long, or malformed messages', async () => {
    const { app, prisma, token } = makeApp()
    expect((await request(app).post('/api/matches/demo/chat').send({ text: 'hello' })).status).toBe(401)
    expect((await request(app).post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text: '' })).status).toBe(400)
    expect((await request(app).post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text: '   ' })).status).toBe(400)
    expect((await request(app).post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text: 'x'.repeat(501) })).status).toBe(400)
    expect((await request(app).post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text: 'ok', role: 'admin' })).status).toBe(400)
    expect(prisma.message.create).not.toHaveBeenCalled()
  })

  it('enforces the per-user five-message sliding window and returns Retry-After', async () => {
    let now = 500
    const limiter = createChatRateLimiter({ limit: 2, windowMs: 10_000, clock: () => now })
    const { app, prisma, publisher, token } = makeApp({ chatRateLimiter: limiter })
    const post = () => request(app).post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text: 'Good ball' })

    expect((await post()).status).toBe(201)
    expect((await post()).status).toBe(201)
    const limited = await post()
    expect(limited.status).toBe(429)
    expect(limited.headers['retry-after']).toBe('10')
    expect(limited.body.error).toMatch(/too quickly/i)
    expect(prisma.message.create).toHaveBeenCalledTimes(2)
    expect(publisher).not.toHaveBeenCalled()

    now += 10_000
    expect((await post()).status).toBe(201)
  })

  it('creates pending messages and does not expose or broadcast them before approval', async () => {
    const order = []
    const { app, prisma, publisher, fanToken } = makeApp({ createMessage: async ({ data }) => {
      order.push('persisted-pending')
      expect(data).toMatchObject({ matchId: 'demo', userId: fan.id, text: 'Six!', moderationStatus: 'pending' })
      return { id: 21, matchId: 'demo', text: data.text, moderationStatus: data.moderationStatus, createdAt: stamp, user: fan }
    } })
    publisher.mockImplementation(() => order.push('broadcast'))
    const response = await request(app).post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`).send({ text: ' Six! ' })

    expect(response.status).toBe(201)
    expect(response.body.message).toMatchObject({ id: 21, moderationStatus: 'pending', text: 'Six!' })
    expect(order).toEqual(['persisted-pending'])
    expect(publisher).not.toHaveBeenCalled()
    expect(prisma.message.create).toHaveBeenCalledTimes(1)
  })

  it('automatically persists safe messages as approved and broadcasts only after persistence', async () => {
    const order = []
    const { app, prisma, publisher, fanToken } = makeApp({
      chatModerator: async (text) => { order.push(`moderated:${text}`); return { decision: 'safe' } },
      createMessage: async ({ data }) => {
        order.push(`persisted:${data.moderationStatus}`)
        return { id: 25, matchId: 'demo', text: data.text, moderationStatus: data.moderationStatus, createdAt: stamp, user: fan }
      },
    })
    publisher.mockImplementation((event) => order.push(`broadcast:${event.message.moderationStatus}`))

    const response = await request(app).post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`).send({ text: 'Great shot, well played!' })

    expect(response.status).toBe(201)
    expect(response.body.message.moderationStatus).toBe('approved')
    expect(order).toEqual(['moderated:Great shot, well played!', 'persisted:approved', 'broadcast:approved'])
    expect(prisma.message.create).toHaveBeenCalledTimes(1)
  })

  it('blocks abusive content with HTTP 422 before persistence or broadcast', async () => {
    const { app, prisma, publisher, fanToken } = makeApp({
      chatModerator: vi.fn().mockResolvedValue({ decision: 'abusive' }),
    })
    const response = await request(app).post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`).send({ text: 'abusive content' })

    expect(response.status).toBe(422)
    expect(response.body.error).toMatch(/blocked by chat moderation/i)
    expect(prisma.message.create).not.toHaveBeenCalled()
    expect(publisher).not.toHaveBeenCalled()
  })

  it('fails closed to admin review if the moderation provider fails', async () => {
    const { app, prisma, publisher, fanToken } = makeApp({
      chatModerator: vi.fn().mockRejectedValue(new Error('private provider detail')),
    })
    const response = await request(app).post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`).send({ text: 'Needs a human review' })

    expect(response.status).toBe(201)
    expect(response.body.message.moderationStatus).toBe('pending')
    expect(prisma.message.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ moderationStatus: 'pending' }),
    }))
    expect(publisher).not.toHaveBeenCalled()
    expect(JSON.stringify(response.body)).not.toContain('private provider detail')
  })

  it('serves a bounded pending queue only to admins', async () => {
    const row = { id: 7, matchId: 'demo', text: 'Pending', moderationStatus: 'pending', createdAt: stamp, user: fan }
    const { app, prisma, fanToken, adminToken } = makeApp({ rows: [row] })
    expect((await request(app).get('/api/matches/demo/chat/moderation')).status).toBe(401)
    expect((await request(app).get('/api/matches/demo/chat/moderation').set('Authorization', `Bearer ${fanToken}`)).status).toBe(403)
    expect((await request(app).post('/api/matches/demo/chat').set('Authorization', `Bearer ${adminToken}`).send({ text: 'Admin cannot send' })).status).toBe(403)
    const response = await request(app).get('/api/matches/demo/chat/moderation?limit=1')
      .set('Authorization', `Bearer ${adminToken}`)
    expect(response.status).toBe(200)
    expect(response.body.messages).toMatchObject([{ id: 7, moderationStatus: 'pending' }])
    expect(prisma.message.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { matchId: 'demo', moderationStatus: 'pending' }, orderBy: { id: 'desc' }, take: 2,
    }))
  })

  it('approves a pending message before broadcasting once and makes repeated approval idempotent', async () => {
    const order = []
    let status = 'pending'
    const row = () => ({ id: 33, matchId: 'demo', text: 'Safe message', moderationStatus: status, createdAt: stamp, user: fan })
    const { app, prisma, publisher, adminToken } = makeApp()
    prisma.message.updateMany.mockImplementation(async ({ data }) => {
      if (status !== 'pending') return { count: 0 }
      status = data.moderationStatus
      order.push(`updated:${status}`)
      return { count: 1 }
    })
    prisma.message.findUnique.mockImplementation(async () => { order.push(`read:${status}`); return row() })
    publisher.mockImplementation((event) => order.push(`broadcast:${event.message.moderationStatus}`))

    const first = await request(app).patch('/api/matches/demo/chat/33/moderation')
      .set('Authorization', `Bearer ${adminToken}`).send({ action: 'approve' })
    const repeated = await request(app).patch('/api/matches/demo/chat/33/moderation')
      .set('Authorization', `Bearer ${adminToken}`).send({ action: 'approve' })

    expect(first.status).toBe(200)
    expect(first.body.message.moderationStatus).toBe('approved')
    expect(repeated.status).toBe(200)
    expect(publisher).toHaveBeenCalledTimes(1)
    expect(order.indexOf('broadcast:approved')).toBeGreaterThan(order.indexOf('updated:approved'))
  })

  it('rejects messages without broadcasting and prevents opposite repeat decisions', async () => {
    let status = 'pending'
    const { app, publisher, adminToken, prisma } = makeApp()
    prisma.message.updateMany.mockImplementation(async ({ data }) => {
      if (status !== 'pending') return { count: 0 }
      status = data.moderationStatus
      return { count: 1 }
    })
    prisma.message.findUnique.mockImplementation(async () => ({
      id: 44, matchId: 'demo', text: 'Rejected content', moderationStatus: status, createdAt: stamp, user: fan,
    }))

    const rejected = await request(app).patch('/api/matches/demo/chat/44/moderation')
      .set('Authorization', `Bearer ${adminToken}`).send({ action: 'reject' })
    const conflicting = await request(app).patch('/api/matches/demo/chat/44/moderation')
      .set('Authorization', `Bearer ${adminToken}`).send({ action: 'approve' })
    expect(rejected.status).toBe(200)
    expect(rejected.body.message.moderationStatus).toBe('rejected')
    expect(conflicting.status).toBe(409)
    expect(publisher).not.toHaveBeenCalled()
  })

  it('restricts private status to the authenticated author, with no body text or public cache', async () => {
    const { app, prisma, fanToken, adminToken } = makeApp({ rows: [{ id: 5, moderationStatus: 'rejected' }] })
    const url = '/api/matches/demo/chat/status?ids=5'
    await request(app).get(url).expect(401)
    await request(app).get(url).set('Authorization', 'Bearer ' + adminToken).expect(403)
    await request(app).get(url + ',0').set('Authorization', 'Bearer ' + fanToken).expect(400)
    const result = await request(app).get(url).set('Authorization', 'Bearer ' + fanToken).expect(200)
    expect(result.headers['cache-control']).toContain('no-store')
    expect(result.body.messages).toEqual([{ id: 5, moderationStatus: 'rejected' }])
    expect(prisma.message.findMany).toHaveBeenCalledWith({
      where: { userId: fan.id, matchId: 'demo', id: { in: [5] } },
      select: { id: true, moderationStatus: true },
    })
  })

  it('coalesces concurrent retries, recognizes persisted retries and blocks conflicting key reuse', async () => {
    const hold = Promise.withResolvers()
    const chatModerator = vi.fn(() => hold.promise)
    const { app, fanToken, publisher, prisma } = makeApp({ chatModerator })
    const post = (text, key = '14465dbd-6810-420c-b398-ce6305ea5679') =>
      request(app).post('/api/matches/demo/chat').set('Authorization', 'Bearer ' + fanToken)
        .set('Idempotency-Key', key).send({ text }).then(r => r)
    expect((await post('hello', 'invalid')).status).toBe(400)
    const both = Promise.all([post('hello'), post('hello')])
    await vi.waitFor(() => expect(prisma.user.findUnique.mock.calls.length).toBe(3))
    hold.resolve({ decision: 'safe' })
    const [one, two] = await both
    expect(one.status).toBe(201)
    expect(two.body).toEqual(one.body)
    prisma.message.findUnique.mockResolvedValue(one.body.message)
    expect((await post('hello')).body).toEqual(one.body)
    expect((await post('different')).status).toBe(409)
    expect(chatModerator).toHaveBeenCalledOnce()
    expect(prisma.message.create).toHaveBeenCalledOnce()
    expect(publisher).toHaveBeenCalledOnce()
  })

  it('resolves a cross-process unique-key race without broadcasting a second message', async () => {
    const { app, fanToken, prisma, publisher } = makeApp({ chatModerator: async () => ({ decision: 'safe' }) })
    prisma.message.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 90, matchId: 'demo', user: fan, createdAt: stamp, moderationStatus: 'approved', text: 'great',
    })
    prisma.message.create.mockRejectedValueOnce({ code: 'P2002' })
    const r = await request(app).post('/api/matches/demo/chat').set('Authorization', 'Bearer ' + fanToken)
      .set('Idempotency-Key', '14465dbd-6810-420c-b398-ce6305ea5679').send({ text: 'great' }).expect(201)
    expect(r.body.message.id).toBe(90)
    expect(publisher).not.toHaveBeenCalled()
  })
})
