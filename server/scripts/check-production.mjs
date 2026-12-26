import 'dotenv/config'
import { validateRuntime } from '../src/runtime.js'
import { getPrismaClient, disconnectPrisma } from '../src/db/client.js'

async function check() {
  const env = process.env
  if (env.NODE_ENV !== 'production') {
    console.error('NODE_ENV must be production')
    process.exitCode = 1
  }
  for (const key of ['DIRECT_URL', 'GROQ_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY']) {
    console.log(key, env[key]?.trim() ? 'present' : 'unset (optional at runtime)')
  }
  validateRuntime({ ...env, NODE_ENV: 'production' })
  if (process.exitCode) return
  try {
    const match = await getPrismaClient().match.findUnique({
      where: { id: 'demo' }, select: { simulatorState: true },
    })
    if (!match?.simulatorState) {
      console.error('Persisted demo simulator state is missing')
      process.exitCode = 1
      return
    }
    console.log('Production runtime checks passed. Verified TLS and persisted demo state.')
  } finally {
    await disconnectPrisma()
  }
}

check().catch((error) => {
  if (error.code?.startsWith('CONFIG_')) console.error(error.message)
  else console.error('Read-only production check failed. Verify database access and migration status.')
  process.exitCode = 1
})
