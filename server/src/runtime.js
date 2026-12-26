import { readFileSync } from 'node:fs'
import { X509Certificate } from 'node:crypto'
import { browserOrigins } from './middleware/origins.js'

export function sessionUrl(value) {
  const url = URL.parse(value || '')
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname ||
      url.port === '6543' || (url.hostname.includes('pooler') && url.port && url.port !== '5432')) return null
  // Connection-string SSL fields override the pg adapter's verified CA.
  const params = url.searchParams
  if (params.getAll('sslmode').length !== 1 || params.get('sslmode') !== 'verify-full' ||
      ['ssl', 'sslcert', 'sslkey', 'sslnegotiation'].some((key) => params.has(key))) return null
  return url
}

export function validateRuntime(env, port = Number(env.PORT || 3000)) {
  const problems = []
  if (!env.JWT_SECRET?.trim()) problems.push('JWT_SECRET')
  if (!Number.isInteger(port) || port < 0 || port > 65535) problems.push('PORT')
  if (env.NODE_ENV === 'production') {
    if (port === 0) problems.push('PORT')
    if (env.JWT_SECRET && (env.JWT_SECRET.trim().length < 32 || /^(replace[-_]|your[-_]|change[-_])/i.test(env.JWT_SECRET))) {
      problems.push('JWT_SECRET')
    }
    try { browserOrigins(env.BROWSER_ORIGINS ?? '', true) } catch { problems.push('BROWSER_ORIGINS') }
    if (env.TRUST_PROXY && !['loopback', 'false'].includes(env.TRUST_PROXY)) problems.push('TRUST_PROXY')
    if (!sessionUrl(env.DATABASE_URL)?.password) problems.push('DATABASE_URL')
    try {
      const pem = readFileSync(env.SUPABASE_CA_CERT_PATH, 'utf8')
      const certificate = new X509Certificate(pem)
      if (pem.includes('PRIVATE KEY') || !certificate.ca || Date.parse(certificate.validTo) <= Date.now() ||
          Date.parse(certificate.validFrom) > Date.now()) problems.push('SUPABASE_CA_CERT_PATH')
    } catch { problems.push('SUPABASE_CA_CERT_PATH') }
    if (env.DELIVERY_INTERVAL_MS && env.DELIVERY_INTERVAL_MS !== '2000') problems.push('DELIVERY_INTERVAL_MS')
    if (env.MATCH_INTERVAL_MS && env.MATCH_INTERVAL_MS !== '10000') problems.push('MATCH_INTERVAL_MS')
  }
  if (problems.length) {
    const error = new Error('Missing or invalid settings for ' + problems.join(', '))
    error.code = 'CONFIG_' + problems.join('_')
    throw error
  }
}
