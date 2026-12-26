import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import argon2 from 'argon2'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'

const secret = 'day-one-test-secret-with-more-than-32-characters'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('required API contract', () => {
  it.each([
    ['{"password":"private-fixture"', 400],
    [JSON.stringify({ password: 'private-fixture'.repeat(3000) }), 413],
  ])('rejects invalid JSON bodies with a client error (case %#)', async (body, status) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await request(createApp()).post('/api/auth/login').type('json').send(body)
    expect(response.status).toBe(status)
    expect(response.text).not.toContain('private-fixture')
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-fixture')
  })

  it('returns a sanitized error if the database is unavailable', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = createApp({ prismaProvider: () => { throw new Error('private-fixture') } })
    const response = await request(app).get('/api/matches/demo')
    expect(response.status).toBe(500)
    expect(response.body).toEqual({ error: 'Internal server error' })
    expect(JSON.stringify(log.mock.calls)).not.toContain('private-fixture')
  })

  it('restricts browser requests and preflight to configured exact origins', async () => {
    const origin = 'https://fans.example.test'
    vi.stubEnv('BROWSER_ORIGINS', origin + ', http://localhost:5173')
    const app = createApp()
    await request(app).get('/api/health').expect(200)
    await request(app).options('/api/matches/demo/chat').set('Origin', origin)
      .set('Access-Control-Request-Method', 'POST').expect('Access-Control-Allow-Origin', origin).expect(204)
    await request(app).get('/api/health').set('Origin', origin + '.invalid').expect(403)
    await request(app).get('/api/health').set('Origin', 'null').expect(403)
  })

  it('rejects invalid origin policy at startup', () => {
    vi.stubEnv('BROWSER_ORIGINS', 'https://example.test/path')
    expect(() => createApp()).toThrow(/BROWSER_ORIGINS/)
  })

  it('returns the exact health JSON', async () => {
    const response = await request(createApp()).get('/api/health')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ status: 'ok' })
  })
})

describe('authentication and roles', () => {
  it('creates a fan account and never returns its password hash', async () => {
    process.env.JWT_SECRET = secret
    const create = vi.fn().mockImplementation(({ data }) => ({ id: 11, ...data }))
    const app = createApp({
      prismaProvider: () => ({ user: { create } }),
      simulatorStarter: vi.fn(),
    })

    const response = await request(app).post('/api/auth/signup').send({
      email: ' FAN@Example.com ',
      name: ' Fan One ',
      password: 'a-long-enough-password',
    })

    expect(response.status).toBe(201)
    expect(response.body.user).toEqual({ id: 11, name: 'Fan One', role: 'fan' })
    expect(response.body.passwordHash).toBeUndefined()
    expect(jwt.verify(response.body.token, secret).sub).toBe('11')
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ email: 'fan@example.com', role: 'fan' }),
    })
    expect(await argon2.verify(create.mock.calls[0][0].data.passwordHash, 'a-long-enough-password')).toBe(true)
  })

  it('validates email format before writing an account', async () => {
    process.env.JWT_SECRET = secret
    const create = vi.fn()
    const app = createApp({ prismaProvider: () => ({ user: { create } }), simulatorStarter: vi.fn() })

    const response = await request(app).post('/api/auth/signup').send({
      email: 'not-an-email', name: 'Fan One', password: 'a-long-enough-password',
    })

    expect(response.status).toBe(400)
    expect(create).not.toHaveBeenCalled()
  })

  it('returns HTTP 409 when a case-normalized email violates the unique constraint', async () => {
    process.env.JWT_SECRET = secret
    const create = vi.fn().mockRejectedValue(Object.assign(new Error('duplicate'), { code: 'P2002' }))
    const app = createApp({ prismaProvider: () => ({ user: { create } }), simulatorStarter: vi.fn() })

    const response = await request(app).post('/api/auth/signup').send({
      email: ' FAN@Example.com ', name: 'Duplicate Fan', password: 'a-long-enough-password',
    })

    expect(response.status).toBe(409)
    expect(response.body.error).toMatch(/already registered/i)
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ email: 'fan@example.com', role: 'fan' }),
    })
  })

  it('does not let a signup request assign itself the admin role', async () => {
    const create = vi.fn()
    const app = createApp({
      prismaProvider: () => ({ user: { create } }),
      simulatorStarter: vi.fn(),
    })
    process.env.JWT_SECRET = secret

    const response = await request(app).post('/api/auth/signup').send({
      email: 'fan@example.com',
      name: 'Fan',
      password: 'a-long-enough-password',
      role: 'admin',
    })

    expect(response.status).toBe(400)
    expect(create).not.toHaveBeenCalled()
  })

  it('denies a fan access to simulator controls', async () => {
    process.env.JWT_SECRET = secret
    const token = jwt.sign({ sub: '7' }, secret, { expiresIn: '1h' })
    const app = createApp({
      prismaProvider: () => ({ user: { findUnique: vi.fn().mockResolvedValue({ id: 7, role: 'fan' }) } }),
      simulatorStarter: vi.fn(),
    })

    const response = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${token}`)

    expect(response.status).toBe(403)
  })

  it('allows a real admin through the server-side simulator role check', async () => {
    process.env.JWT_SECRET = secret
    const token = jwt.sign({ sub: '8' }, secret, { expiresIn: '1h' })
    const simulatorStarter = vi.fn().mockResolvedValue(true)
    const app = createApp({
      prismaProvider: () => ({ user: { findUnique: vi.fn().mockResolvedValue({ id: 8, role: 'admin' }) } }),
      simulatorStarter,
    })

    const response = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${token}`)

    expect(response.status).toBe(202)
    expect(simulatorStarter).toHaveBeenCalledWith('demo')
  })

  it('rejects an expired token', async () => {
    process.env.JWT_SECRET = secret
    const token = jwt.sign({ sub: '7' }, secret, { expiresIn: -1 })
    const app = createApp({
      prismaProvider: () => ({ user: { findUnique: vi.fn() } }),
      simulatorStarter: vi.fn(),
    })

    const response = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${token}`)

    expect(response.status).toBe(401)
  })
})
