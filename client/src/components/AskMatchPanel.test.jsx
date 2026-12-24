import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { AskMatchPanel } from './AskMatchPanel.jsx'
import { createAskMatchSubmitter } from '../lib/askMatch.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise })
  return { promise, resolve, reject }
}

describe('Ask the Match frontend', () => {
  it('renders the accessible question form, suggestions and empty state', () => {
    const html = renderToStaticMarkup(<AskMatchPanel matchId="demo" apiClient={{ askMatch: vi.fn() }} />)
    expect(html).toContain('aria-labelledby="ask-match-heading"')
    expect(html).toContain('for="ask-match-question-demo"')
    expect(html).toContain('Ask the Match')
    expect(html).toContain('Who is the top scorer?')
    expect(html).toContain('Your answer will appear here.')
  })

  it('prevents duplicate in-flight submissions and returns the answer from the matching request', async () => {
    const request = deferred()
    const apiClient = { askMatch: vi.fn(() => request.promise) }
    const submitter = createAskMatchSubmitter({ apiClient, matchId: 'demo' })
    const first = submitter.submit('Who is the top scorer?')
    await expect(submitter.submit('What is the current score?')).resolves.toEqual({ ignored: true })
    expect(apiClient.askMatch).toHaveBeenCalledOnce()
    request.resolve('Asha Batter leads the stored scorecard.')
    await expect(first).resolves.toEqual({ answer: 'Asha Batter leads the stored scorecard.' })
  })

  it('cancels stale requests on cleanup and permits a later request', async () => {
    const request = deferred()
    const apiClient = { askMatch: vi.fn().mockReturnValueOnce(request.promise).mockResolvedValueOnce('India: 4/0.') }
    const submitter = createAskMatchSubmitter({ apiClient, matchId: 'demo' })
    const oldRequest = submitter.submit('What is the current score?')
    const oldSignal = apiClient.askMatch.mock.calls[0][2].signal
    submitter.cancel()
    expect(oldSignal.aborted).toBe(true)
    await expect(submitter.submit('What is the current score?')).resolves.toEqual({ answer: 'India: 4/0.' })
    request.resolve('stale result')
    await expect(oldRequest).resolves.toEqual({ ignored: true })
  })

  it('rejects invalid questions before making a request', async () => {
    const apiClient = { askMatch: vi.fn() }
    const submitter = createAskMatchSubmitter({ apiClient, matchId: 'demo' })
    await expect(submitter.submit('  ')).rejects.toThrow('3 to 300 characters')
    expect(apiClient.askMatch).not.toHaveBeenCalled()
  })
})
