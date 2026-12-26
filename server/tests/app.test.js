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
  it('limits normalized login accounts across IPs before database access and resets after one minute', async () => {
    vi.stubEnv('TRUST_PROXY', 'loopback')
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const findUnique = vi.fn().mockResolvedValue(null)
    const app = createApp({ prismaProvider: () => ({ user: { findUnique } }) })
    const attempt = (i) => request(app).post('/api/auth/login').set('X-Forwarded-For', '192.0.2.' + i)
      .send({ email: i % 2 ? 'FAN@example.test' : ' fan@example.test ', password: 'test-only' })
    for (let i = 1; i <= 5; i++) await attempt(i).expect(401)
    await attempt(6).expect(429).expect('Retry-After', '60')
    expect(findUnique).toHaveBeenCalledTimes(5)
    clock.mockReturnValue(61000)
    await attempt(7).expect(401)
  })

  it('limits login and signup separately and ignores forwarded IPs by default', async () => {
    vi.stubEnv('TRUST_PROXY', 'false')
    const app = createApp()
    for (const [route, limit] of [['signup', 10], ['login', 20]]) {
      const attempt = (i) => request(app).post('/api/auth/' + route).set('X-Forwarded-For', '192.0.2.' + i).send({})
      for (let i = 1; i <= limit; i++) await attempt(i).expect(400)
      await attempt(limit + 1).expect(429).expect('Retry-After', /^\d+$/)
    }
  })

  it('uses the nearest untrusted client behind the loopback proxy', async () => {
    vi.stubEnv('TRUST_PROXY', 'loopback')
    const app = createApp()
    const signup = (address) => request(app).post('/api/auth/signup').set('X-Forwarded-For', address).send({})
    for (let i = 0; i < 10; i++) await signup('192.0.2.5').expect(400)
    await signup('192.0.2.20, 192.0.2.5').expect(429)
    await signup('192.0.2.20').expect(400)
    vi.stubEnv('TRUST_PROXY', 'true')
    expect(() => createApp()).toThrow(/TRUST_PROXY/)
  })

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
