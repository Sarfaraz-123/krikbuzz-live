import 'dotenv/config'
import argon2 from 'argon2'
import { getPrismaClient, disconnectPrisma } from '../src/db/client.js'
import { logSafeError } from '../src/logging.js'
import { createInningsState } from '../src/simulator/state.js'

const teamSeeds = [
  {
    name: 'India',
    code: 'IND',
    players: [
      ['Virat Kohli', false],
      ['Rohit Sharma', false],
      ['Shubman Gill', false],
      ['Suryakumar Yadav', false],
      ['Rishabh Pant', false],
      ['Hardik Pandya', true],
      ['Ravindra Jadeja', true],
      ['Jasprit Bumrah', true],
      ['Mohammed Siraj', true],
      ['Kuldeep Yadav', true],
      ['Arshdeep Singh', true],
    ],
  },
  {
    name: 'Australia',
    code: 'AUS',
    players: [
      ['David Warner', false],
      ['Travis Head', false],
      ['Steve Smith', false],
      ['Marnus Labuschagne', false],
      ['Glenn Maxwell', true],
      ['Mitchell Marsh', true],
      ['Pat Cummins', true],
      ['Mitchell Starc', true],
      ['Josh Hazlewood', true],
      ['Adam Zampa', true],
      ['Alex Carey', false],
    ],
  },
]

function requireSeedConfiguration() {
  if (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD) {
    throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD in server/.env before running the seed.')
  }
}

async function seed() {
  requireSeedConfiguration()
  const prisma = getPrismaClient()
  await prisma.$connect()
  const email = process.env.ADMIN_EMAIL.trim().toLowerCase()
  const passwordHash = await argon2.hash(process.env.ADMIN_PASSWORD, { type: argon2.argon2id })

  await prisma.$transaction(async (tx) => {
    const teams = {}
    for (const seedTeam of teamSeeds) {
      const team = await tx.team.upsert({
        where: { code: seedTeam.code },
        create: { name: seedTeam.name, code: seedTeam.code },
        update: { name: seedTeam.name },
      })
      teams[seedTeam.code] = team

      for (const [index, [name, isBowler]] of seedTeam.players.entries()) {
        await tx.player.upsert({
          where: { teamId_name: { teamId: team.id, name } },
          create: { teamId: team.id, name, battingOrder: index + 1, isBowler },
          update: { battingOrder: index + 1, isBowler },
        })
      }
    }

    await tx.user.upsert({
      where: { email },
      create: { email, name: 'Krikbuzz Admin', passwordHash, role: 'admin' },
      update: { name: 'Krikbuzz Admin', passwordHash, role: 'admin' },
    })

    let match = await tx.match.findUnique({ where: { id: 'demo' } })
    if (!match) {
      match = await tx.match.create({
        data: { id: 'demo', teamAId: teams.IND.id, teamBId: teams.AUS.id, currentCycle: 1, lastSeq: 0 },
      })
    }

    if (!match.simulatorState) {
      if (match.lastSeq !== 0) {
        throw new Error('Demo match has deliveries but no simulator state; refusing to reset it.')
      }

      const innings = await tx.innings.upsert({
        where: { matchId_cycle_number: { matchId: 'demo', cycle: 1, number: 1 } },
        create: { matchId: 'demo', cycle: 1, number: 1, battingTeamId: teams.IND.id },
        update: {},
      })
      const battingPlayers = await tx.player.findMany({
        where: { teamId: teams.IND.id },
        orderBy: { battingOrder: 'asc' },
      })
      const bowlingPlayers = await tx.player.findMany({
        where: { teamId: teams.AUS.id },
        orderBy: { battingOrder: 'asc' },
      })
      const simulatorState = createInningsState({
        cycle: 1,
        inningsNumber: 1,
        inningsId: innings.id,
        battingTeamId: teams.IND.id,
        bowlingTeamId: teams.AUS.id,
        battingPlayers,
        bowlingPlayers,
      })
      await tx.match.update({ where: { id: 'demo' }, data: { simulatorState, currentCycle: 1 } })
    }
  }, { maxWait: 10_000, timeout: 60_000 })

  console.log('Seeded teams, players, demo match, and admin account.')
  await disconnectPrisma()
}

seed().catch(async (error) => {
  logSafeError('Database seed failed', error)
  await disconnectPrisma()
  process.exitCode = 1
})
