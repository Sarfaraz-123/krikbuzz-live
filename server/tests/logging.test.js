import { afterEach, describe, expect, it, vi } from 'vitest'
import { logSafeError } from '../src/logging.js'

afterEach(() => vi.restoreAllMocks())

describe('safe error logging', () => {
  it('does not print an error message that may contain a database URL', () => {
    const output = vi.spyOn(console, 'error').mockImplementation(() => {})
    const error = new Error('postgresql://db-user:db-password@private-host/private-db')

    logSafeError('Database operation failed', error)

    expect(output).toHaveBeenCalledWith('Database operation failed: Error')
    expect(output.mock.calls.flat().join(' ')).not.toContain('db-password')
  })
})
