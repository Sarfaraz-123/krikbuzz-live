import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'

const testSecret = 'chat-test-secret-long-enough-for-a-test-only-token'
const fan = { id: 7, email: 'fan@example.test', name: 'Krik Fan', role: 'fan' }
const stamp = new Date('2026-12-24T06:00:00.000Z')

afterEach(() => vi.unstubAllEnvs())

function makeApp({ rows = [], match = { id: 'demo' }, createMessage, authUser = fan } = {}) {
  vi.stubEnv('JWT_SECRET', testSecret)
  const prisma = {
    match: { findUnique: vi.fn().mockImplementation(({ where }) => Promise.resolve(where.id === 'demo' ? match : null)) },
    user: { findUnique: vi.fn().mockResolvedValue(authUser) },
    message: {
      findMany: vi.fn().mockResolvedValue(rows),
      create: vi.fn(createMessage ?? (async ({ data }) => ({
        id: 9, matchId: data.matchId, text: data.text, createdAt: stamp, user: { id: fan.id, name: fan.name },
      }))),
    },
  }
  const publisher = vi.fn()
  const app = createApp({ prismaProvider: () => prisma, simulatorStarter: vi.fn(), matchEventPublisher: publisher })
  const token = jwt.sign({ sub: String(fan.id) }, testSecret)
  return { app, prisma, publisher, token }
}

describe('match chat APIs', () => {
  it('returns the newest bounded public history in chronological order', async () => {
    const rows = [
      { id: 12, matchId: 'demo', text: 'third', createdAt: stamp, user: fan },
      { id: 11, matchId: 'demo', text: 'second', createdAt: stamp, user: fan },
      { id: 10, matchId: 'demo', text: 'oldest selected', createdAt: stamp, user: fan },
    ]
    const { app, prisma } = makeApp({ rows })
    const response = await request(app).get('/api/matches/demo/chat?limit=2')

    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ matchId: 'demo', hasMore: true, nextBeforeId: 11, nextAfterId: null })
    expect(response.body.messages.map(({ id }) => id)).toEqual([11, 12])
    expect(prisma.message.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { id: 'desc' }, take: 3 }))
  })

  it('paginates older and missed messages using independent cursors', async () => {
    const older = { id: 7, matchId: 'demo', text: 'older', createdAt: stamp, user: fan }
    const { app, prisma } = makeApp({ rows: [older] })
    const olderResponse = await request(app).get('/api/matches/demo/chat?beforeId=8&limit=1')
    expect(olderResponse.status).toBe(200)
    expect(olderResponse.body.messages).toEqual([{ id: older.id, matchId: older.matchId, text: older.text, createdAt: stamp.toISOString(), user: { id: fan.id, name: fan.name } }])
    expect(prisma.message.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { lt: 8 } }), orderBy: { id: 'desc' } }))

    const missed = { ...older, id: 9, text: 'missed while reconnecting' }
    prisma.message.findMany.mockResolvedValueOnce([missed])
    const afterResponse = await request(app).get('/api/matches/demo/chat?afterId=8&limit=1')
    expect(afterResponse.status).toBe(200)
    expect(afterResponse.body.messages.map(({ id }) => id)).toEqual([9])
    expect(prisma.message.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { gt: 8 } }), orderBy: { id: 'asc' } }))
  })

  it('validates cursors, limits, and known match IDs', async () => {
    const { app } = makeApp()
    expect((await request(app).get('/api/matches/demo/chat?limit=101')).status).toBe(400)
    expect((await request(app).get('/api/matches/demo/chat?beforeId=4&afterId=5')).status).toBe(400)
    expect((await request(app).get('/api/matches/missing/chat')).status).toBe(404)
  })

  it('requires an authenticated fan and validates content before persisting', async () => {
    const { app, prisma, token } = makeApp()
    expect((await request(app).post('/api/matches/demo/chat').send({ text: 'hello' })).status).toBe(401)
    expect((await request(app).post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text: '   ' })).status).toBe(400)
    expect((await request(app).post('/api/matches/demo/chat').set('Authorization', `Bearer ${token}`).send({ text: 'x'.repeat(501) })).status).toBe(400)
    expect(prisma.message.create).not.toHaveBeenCalled()
  })

  it('rejects authenticated admin accounts from the fan chat', async () => {
    const admin = { ...fan, role: 'admin' }
    const { app, prisma } = makeApp({ authUser: admin })
    const token = jwt.sign({ sub: String(admin.id) }, testSecret)
    const response = await request(app).post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${token}`).send({ text: 'Hello fans' })
    expect(response.status).toBe(403)
    expect(prisma.message.create).not.toHaveBeenCalled()
  })

  it('commits a fan message before publishing it to match subscribers', async () => {
    const order = []
    const row = { id: 21, matchId: 'demo', text: 'Six!', createdAt: stamp, user: { id: fan.id, name: fan.name } }
    const { app, publisher, token } = makeApp({ createMessage: async ({ data }) => {
      order.push('persisted')
      expect(data).toMatchObject({ matchId: 'demo', userId: fan.id, text: 'Six!', moderationStatus: 'approved' })
      return row
    } })
    publisher.mockImplementation(() => order.push('broadcast'))
    const response = await request(app).post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${token}`).send({ text: ' Six! ' })

    expect(response.status).toBe(201)
    expect(response.body.message).toMatchObject({ id: 21, matchId: 'demo', text: 'Six!', user: { id: 7, name: 'Krik Fan' } })
    expect(order).toEqual(['persisted', 'broadcast'])
    expect(publisher).toHaveBeenCalledWith({ type: 'chat_message', matchId: 'demo', message: expect.objectContaining({ id: 21 }) })
  })
})
