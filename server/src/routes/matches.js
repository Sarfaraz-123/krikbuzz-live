import { Router } from 'express'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { asyncHandler, HttpError } from '../errors.js'
import { startSimulator } from '../simulator/runner.js'

export function createMatchRouter({ prismaProvider, simulatorStarter = startSimulator }) {
  const router = Router()

  router.post('/:id/simulate', requireAuth(prismaProvider), requireRole('admin'), asyncHandler(async (req, res) => {
    const started = await simulatorStarter(req.params.id)
    if (!started) throw new HttpError(409, 'Simulator is already running')
    return res.status(202).json({ status: 'started', matchId: req.params.id })
  }))

  return router
}
