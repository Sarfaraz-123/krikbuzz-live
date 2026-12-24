import 'dotenv/config'
import { disconnectPrisma, getPrismaClient } from '../src/db/client.js'
import { serializeBallEvent } from '../src/services/ballEvent.js'
import { aiService } from '../src/services/aiService.js'
import { createCommentaryQueue } from '../src/services/commentaryQueue.js'

let result
try {
  const prisma = getPrismaClient()
  const storedBall = await prisma.ball.findFirst({
    where: { matchId: 'demo' },
    orderBy: { seq: 'desc' },
    include: {
      striker: true,
      nonStriker: true,
      bowler: true,
      innings: { select: { number: true } },
    },
  })
  if (!storedBall) throw new Error('A persisted demo delivery is required for this read-only verification.')

  const event = serializeBallEvent(storedBall, storedBall.innings.number)
  const groqOnly = {
    generateText: (request) => aiService.generateText({
      ...request,
      provider: 'groq',
      model: process.env.AI_COMMENTARY_GROQ_MODEL || 'openai/gpt-oss-20b',
    }),
  }
  const output = []
  const queue = createCommentaryQueue({
    ai: groqOnly,
    env: {},
    config: { batchSize: 1, flushMs: 0, concurrency: 1, capacity: 1 },
    publish: (commentary) => output.push(commentary),
  })
  queue.enqueue(event)
  await queue.flush()
  result = output[0]
  if (!result || result.seq !== event.seq) throw new Error('No correctly sequence-mapped commentary result was produced.')
  process.stdout.write(`${JSON.stringify({
    matchId: result.matchId,
    seq: result.seq,
    cycle: result.cycle,
    innings: result.innings,
    source: result.source,
    fallbackReason: result.fallbackReason,
    text: result.text,
  }, null, 2)}\n`)
  if (result.source !== 'ai') process.exitCode = 1
} catch (error) {
  process.stderr.write(`${JSON.stringify({ ok: false, category: error?.name || 'Error' })}\n`)
  process.exitCode = 1
} finally {
  await disconnectPrisma().catch(() => {})
}
