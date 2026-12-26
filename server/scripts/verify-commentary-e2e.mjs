import 'dotenv/config'
import WebSocket from 'ws'
import { getPrismaClient } from '../src/db/client.js'

const matchId = 'demo'
const baseUrl = process.env.COMMENTARY_VERIFY_WS_URL || `ws://127.0.0.1:${process.env.PORT || 3000}`
const prisma = getPrismaClient()
let socket
let timeout

try {
  await prisma.$connect()
  const match = await prisma.match.findUnique({ where: { id: matchId }, select: { lastSeq: true } })
  if (!match) throw new Error('The demo match does not exist.')
  const initialSeq = match.lastSeq
  const endpoint = new URL('/ws', baseUrl)
  endpoint.searchParams.set('matchId', matchId)
  endpoint.searchParams.set('since', String(initialSeq))
  endpoint.searchParams.set('commentarySince', String(Math.max(0, initialSeq - 5)))

  const result = await new Promise((resolve, reject) => {
    const liveBalls = new Set()
    const updates = new Map()
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (error) reject(error)
      else resolve(value)
    }
    const verifyIfReady = async (seq) => {
      if (!liveBalls.has(seq) || !updates.has(seq) || settled) return
      const frame = updates.get(seq)
      try {
        const row = await prisma.ball.findUnique({
          where: { matchId_seq: { matchId, seq } },
          select: { cycle: true, commentary: true, commentarySource: true, commentaryFallbackReason: true },
        })
        if (!row || row.cycle !== frame.cycle || row.commentary !== frame.commentary.text ||
          row.commentarySource !== frame.commentary.source || row.commentaryFallbackReason !== frame.commentary.fallbackReason) {
          finish(new Error('The received commentary frame did not match its persisted delivery row.'))
          return
        }
        finish(null, { seq, cycle: row.cycle, source: row.commentarySource, fallbackReason: row.commentaryFallbackReason, text: row.commentary })
      } catch (error) {
        finish(error)
      }
    }

    timeout = setTimeout(() => finish(new Error('No newly generated, persisted commentary arrived within 30 seconds.')), 30_000)
    socket = new WebSocket(endpoint)
    socket.on('error', (error) => finish(error))
    socket.on('close', (code) => {
      if (!settled && code !== 1000) finish(new Error(`WebSocket closed before commentary verification (code ${code}).`))
    })
    socket.on('message', (payload) => {
      let frame
      try { frame = JSON.parse(payload.toString()) } catch { return }
      if (frame.type === 'error') {
        finish(new Error(`WebSocket synchronization failed (${frame.code ?? 'unknown'}).`))
        return
      }
      if (frame.matchId !== matchId) return
      if (frame.type === 'ball' && frame.seq > initialSeq) {
        liveBalls.add(frame.seq)
        void verifyIfReady(frame.seq)
      } else if (frame.type === 'commentary_update' && frame.seq > initialSeq) {
        updates.set(frame.seq, frame)
        void verifyIfReady(frame.seq)
      }
    })
  })

  process.stdout.write(`${JSON.stringify({ verified: true, matchId, ...result })}\n`)
} catch (error) {
  process.stderr.write(`Commentary E2E verification failed: ${error?.message || 'unknown error'}\n`)
  process.exitCode = 1
} finally {
  clearTimeout(timeout)
  if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, 'Verification complete')
  await prisma.$disconnect()
}
