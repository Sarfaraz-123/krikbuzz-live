export function logSafeError(context, error) {
  const name = typeof error?.name === 'string' ? error.name : 'Error'
  const code = typeof error?.code === 'string' ? ` code=${error.code}` : ''
  console.error(`${context}: ${name}${code}`)
}
