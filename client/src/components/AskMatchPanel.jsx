import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Sparkles } from 'lucide-react'
import { api } from '../lib/api.js'
import { createAskMatchSubmitter } from '../lib/askMatch.js'

const SUGGESTIONS = [
  'What is the current score?',
  'Who is the top scorer?',
  'What is the target?',
  'Show the bowling figures.',
]

export function AskMatchPanel({ matchId, apiClient = api }) {
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  const [requestState, setRequestState] = useState('empty')
  const [error, setError] = useState('')
  const mountedRef = useRef(true)
  const submitter = useMemo(() => createAskMatchSubmitter({ apiClient, matchId }), [apiClient, matchId])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      submitter.cancel()
    }
  }, [submitter])

  async function ask(value = question) {
    const trimmed = value.trim()
    if (!trimmed || submitter.pending) return
    setQuestion(trimmed)
    setRequestState('loading')
    setError('')
    try {
      const result = await submitter.submit(trimmed)
      if (!mountedRef.current || result.ignored) return
      setAnswer(result.answer)
      setRequestState('success')
    } catch (requestError) {
      if (!mountedRef.current || requestError?.name === 'AbortError') return
      setError(requestError?.message || 'The match answer could not be loaded. Please try again.')
      setRequestState('error')
    }
  }

  function submit(event) {
    event.preventDefault()
    void ask()
  }

  return (
    <section className="ask-match-panel panel" aria-labelledby="ask-match-heading" aria-busy={requestState === 'loading'}>
      <div className="ask-match-heading">
        <div>
          <p className="eyebrow">MATCH FACTS</p>
          <h2 id="ask-match-heading"><Sparkles size={17} aria-hidden="true" /> Ask the Match</h2>
          <p>Ask about scores, players, overs or the result.</p>
        </div>
      </div>

      <form className="ask-match-form" onSubmit={submit}>
        <label className="sr-only" htmlFor={`ask-match-question-${matchId}`}>Your match question</label>
        <input
          id={`ask-match-question-${matchId}`}
          type="text"
          maxLength={300}
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="Ask a question about this match"
          autoComplete="off"
        />
        <button type="submit" disabled={requestState === 'loading' || question.trim().length < 3}>
          {requestState === 'loading' ? 'Checking…' : 'Ask'}
          {requestState !== 'loading' && <ArrowRight size={15} aria-hidden="true" />}
        </button>
      </form>

      <div className="ask-match-suggestions" role="group" aria-label="Suggested questions">
        {SUGGESTIONS.map((suggestion) => (
          <button key={suggestion} type="button" disabled={requestState === 'loading'} onClick={() => void ask(suggestion)}>
            {suggestion}
          </button>
        ))}
      </div>

      <div className="ask-match-response" aria-live="polite" aria-atomic="true">
        {requestState === 'loading' && <p className="ask-match-state" role="status">Checking the stored match data…</p>}
        {requestState === 'empty' && <p className="ask-match-state">Your answer will appear here.</p>}
        {requestState === 'success' && <p className="ask-match-answer">{answer}</p>}
        {requestState === 'error' && <p className="ask-match-error" role="alert">{error}</p>}
      </div>
    </section>
  )
}
