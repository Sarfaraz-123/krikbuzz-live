import 'dotenv/config'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@prisma/client'

let prisma

export function getPrismaClient() {
  if (prisma) return prisma

  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw new Error('DATABASE_URL is required for database-backed routes.')
  }

  const adapter = new PrismaPg({ connectionString })
  prisma = new PrismaClient({ adapter })
  return prisma
}

export async function disconnectPrisma() {
  if (!prisma) return
  await prisma.$disconnect()
  prisma = undefined
}
