// Run from server/. The key never goes through stdout, argv or a shell variable.
import { randomBytes } from 'node:crypto'
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { parse } from 'dotenv'

async function initialize() {
  const file = '.env'
  if (!(await lstat(file)).isFile()) throw new Error()
  const previous = await readFile(file, 'utf8')
  const assignments = previous.match(/^[ \t]*(?:export[ \t]+)?JWT_SECRET[ \t]*=.*/gm) ?? []
  const current = parse(previous).JWT_SECRET
  if (assignments.length > 1) throw new Error()
  if (current && current !== parse(await readFile('../.env.example')).JWT_SECRET) {
    console.log('JWT_SECRET is already set. No changes made.')
    return
  }
  const line = 'JWT_SECRET=' + randomBytes(48).toString('base64url')
  const newline = previous.includes('\r\n') ? '\r\n' : '\n'
  const updated = assignments.length
    ? previous.replace(/^[ \t]*(?:export[ \t]+)?JWT_SECRET[ \t]*=.*/m, line)
    : previous + (previous.endsWith('\n') ? '' : newline) + line + newline
  const temporary = '.env.' + randomBytes(12).toString('hex')
  await writeFile(temporary, updated, { mode: 0o600, flag: 'wx' })
  try {
    if (await readFile(file, 'utf8') !== previous) throw new Error()
    await rename(temporary, file)
  } catch (error) {
    await unlink(temporary)
    throw error
  }
  console.log('Generated JWT_SECRET in the private server/.env file.')
}

initialize().catch(() => {
  console.error('Could not initialize JWT_SECRET. Check for a writable server/.env and a single JWT_SECRET entry.')
  process.exitCode = 1
})
