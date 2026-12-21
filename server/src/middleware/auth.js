import jwt from 'jsonwebtoken'
import { HttpError, asyncHandler } from '../errors.js'
import { getPrismaClient } from '../db/client.js'

export function requireAuth(prismaProvider = getPrismaClient) {
  return asyncHandler(async (req, _res, next) => {
    const header = req.get('authorization')
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null
    if (!token) throw new HttpError(401, 'Authentication required')

    let payload
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET)
    } catch {
      throw new HttpError(401, 'Invalid or expired token')
    }

    const userId = Number(payload.sub)
    if (!Number.isSafeInteger(userId) || userId < 1) {
      throw new HttpError(401, 'Invalid or expired token')
    }

    const user = await prismaProvider().user.findUnique({ where: { id: userId } })
    if (!user) throw new HttpError(401, 'Invalid or expired token')
    req.user = user
    next()
  })
}

export function requireRole(role) {
  return (req, _res, next) => {
    if (!req.user) return next(new HttpError(401, 'Authentication required'))
    if (req.user.role !== role) return next(new HttpError(403, 'Forbidden'))
    return next()
  }
}
