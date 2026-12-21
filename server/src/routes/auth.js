import { Router } from 'express'
import argon2 from 'argon2'
import jwt from 'jsonwebtoken'
import { z } from 'zod'
import { getPrismaClient } from '../db/client.js'
import { HttpError, asyncHandler } from '../errors.js'

const signupSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(80),
}).strict()

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
}).strict()

function publicUser(user) {
  return { id: user.id, name: user.name, role: user.role }
}

function issueToken(user) {
  const secret = process.env.JWT_SECRET
  if (!secret) throw new Error('JWT_SECRET is required for authentication.')
  return jwt.sign({ sub: String(user.id) }, secret, { expiresIn: '1h' })
}

export function createAuthRouter(prismaProvider = getPrismaClient) {
  const router = Router()

  router.post('/signup', asyncHandler(async (req, res) => {
    const parsed = signupSchema.safeParse(req.body)
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid sign-up request', parsed.error.issues)
    }

    const { email, password, name } = parsed.data
    const normalizedEmail = email.toLowerCase()
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id })

    let user
    try {
      user = await prismaProvider().user.create({
        data: { email: normalizedEmail, name, passwordHash, role: 'fan' },
      })
    } catch (error) {
      if (error?.code === 'P2002') throw new HttpError(409, 'Email is already registered')
      throw error
    }

    return res.status(201).json({ token: issueToken(user), user: publicUser(user) })
  }))

  router.post('/login', asyncHandler(async (req, res) => {
    const parsed = loginSchema.safeParse(req.body)
    if (!parsed.success) {
      throw new HttpError(400, 'Invalid login request', parsed.error.issues)
    }

    const email = parsed.data.email.toLowerCase()
    const user = await prismaProvider().user.findUnique({ where: { email } })
    if (!user || !(await argon2.verify(user.passwordHash, parsed.data.password))) {
      throw new HttpError(401, 'Email or password is incorrect')
    }

    return res.json({ token: issueToken(user), user: publicUser(user) })
  }))

  return router
}
