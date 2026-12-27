import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Mic, Sparkles, Square, Volume2 } from 'lucide-react'
import { api } from '../lib/api.js'
import { createAskMatchSubmitter } from '../lib/askMatch.js'
import { useAskVoice } from '../lib/useAskVoice.js'

const SUGGESTIONS = [
  'What is the current score?',
  'Who is the top scorer?',
  'What is the target?',
  'Show the bowling figures.',
]

export function AskMatchPanel({ matchId, offline = false, apiClient = api }) {
  return <MatchQuestion key={matchId} matchId={matchId} offline={offline} apiClient={apiClient} />
}

function MatchQuestion({ matchId, offline, apiClient }) {
  const panel = useRef(null)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  const [requestState, setRequestState] = useState('empty')
  const [error, setError] = useState('')
  const voice = useAskVoice(panel, setQuestion)
  const loading = requestState === 'loading'
  const micLabel = voice.listening ? 'Stop listening' : 'Ask by voice'
  const playLabel = voice.speaking ? 'Stop reading answer' : 'Read answer aloud'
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
    if (offline || trimmed.length < 3 || trimmed.length > 300 || submitter.pending || !voice.beforeAsk()) return
    setQuestion(trimmed)
    setRequestState('loading')
    setError('')
    try {
      const result = await submitter.submit(trimmed)
      if (!mountedRef.current || result.ignored) return
      // Only public answer text may reach playback, never a diagnostic payload.
      if (typeof result.answer !== 'string' || !result.answer.trim() ||
          /^\s*(?:[[{<]|(?:api |internal |http )?error\b|\w+Error:|HTTP \d{3})|\bmoderation(?:Status)?\b/i.test(result.answer)) {
        setError('The match answer could not be loaded. Please try again.')
        setRequestState('error')
        return
      }
      setAnswer(result.answer)
      setRequestState('success')
      voice.onAnswer(result.answer)
    } catch (requestError) {
      if (!mountedRef.current || requestError?.name === 'AbortError') return
      setError(requestError?.status === 429
        ? 'Too many questions. Please wait a moment and try again.'
        : 'The match answer could not be loaded. Please try again.')
      setRequestState('error')
    }
  }

  function submit(event) {
    event.preventDefault()
    void ask()
  }

  return (
    <section ref={panel} className="ask-match-panel panel" onKeyDown={event => {
      if (event.key === 'Escape') voice.cancel()
    }} aria-labelledby="ask-match-heading" aria-busy={requestState === 'loading'}>
      <div className="ask-match-heading">
        <div>
          <p className="eyebrow">MATCH FACTS</p>
          <h2 id="ask-match-heading"><Sparkles size={17} aria-hidden="true" /> Ask the Match</h2>
        </div>
        <select className="ask-language" aria-label="Voice input language" title="Voice input language"
          value={voice.language} onChange={event => voice.changeLanguage(event.target.value)}
          disabled={!voice.canListen || voice.listening}>
          <option value="en-IN">English (IN)</option>
          <option value="hi-IN">हिन्दी (IN)</option>
        </select>
      </div>

      <form className="ask-match-form" onSubmit={submit}>
        <label className="sr-only" htmlFor={`ask-match-question-${matchId}`}>Your match question</label>
        <div className="ask-question">
          <input
            id={`ask-match-question-${matchId}`}
            type="text"
            maxLength={300}
            value={question}
            readOnly={voice.listening}
            onChange={event => setQuestion(event.target.value)}
            placeholder="Ask about this match"
            autoComplete="off"
          />
          <button className="ask-voice-button" type="button" title={micLabel} aria-label={micLabel}
            aria-describedby="ask-voice-help" disabled={offline || loading || !voice.canListen}
            onClick={() => voice.listening ? voice.stop() : voice.start(question)}>
            {voice.listening ? <Square size={15} fill="currentColor" aria-hidden="true" /> : <Mic size={18} aria-hidden="true" />}
          </button>
        </div>
        {voice.listening ? (
          <button key="cancel" className="ask-action" type="button" title="Cancel voice input and restore your draft" onClick={voice.cancel}>
            Cancel
          </button>
        ) : (
          <button key="ask" className="ask-action" type="submit" disabled={offline || loading || question.trim().length < 3}>
            {loading ? 'Checking…' : 'Ask'}
            {!loading && <ArrowRight size={15} aria-hidden="true" />}
          </button>
        )}
      </form>

      <div className="ask-voice-controls">
        <label>
          <input type="checkbox" checked={voice.readAloud} disabled={!voice.canSpeak}
            onChange={event => voice.changeReadAloud(event.target.checked)} />
          Read answers aloud
        </label>
        <span role="status" className="ask-listening">
          {voice.listening && <><Mic size={14} aria-hidden="true" /> Listening...</>}
        </span>
      </div>
      <div id="ask-voice-help" className="ask-voice-help">
        {offline
          ? 'Questions and voice search need an internet connection.'
          : voice.canListen
          ? 'Your browser may process speech online. Review the text before asking.'
          : 'Voice input is unavailable in this browser. Type your question instead.'}
        {voice.canListen && voice.language === 'hi-IN' && ' Try “स्कोर क्या है?” Answers are in English.'}
        {!voice.canSpeak && ' Spoken answers are unavailable in this browser.'}
      </div>
      {offline && <p className="ask-match-state" role="status">Reconnect to ask a question. Your saved scorecard remains available above.</p>}
      {voice.feedback && <p className="ask-voice-feedback" role="status">{voice.feedback}</p>}

      <div className="ask-match-suggestions" role="group" aria-label="Suggested questions">
        {SUGGESTIONS.map((suggestion) => (
          <button key={suggestion} type="button" disabled={offline || loading || voice.listening} onClick={() => void ask(suggestion)}>
            {suggestion}
          </button>
        ))}
      </div>

      <div className="ask-match-response" aria-live="polite" aria-atomic="true">
        {requestState === 'loading' && <p className="ask-match-state" role="status">Checking the stored match data…</p>}
        {requestState === 'empty' && <p className="ask-match-state">Your answer will appear here.</p>}
        {requestState === 'success' && <div className="ask-match-answer">
          <p>{answer}</p>
          {voice.canSpeak && <button type="button" className="ask-voice-button" aria-label={playLabel}
            title={playLabel} disabled={voice.listening} onClick={() => voice.togglePlayback(answer)}>
            {voice.speaking ? <Square size={14} fill="currentColor" aria-hidden="true" /> : <Volume2 size={18} aria-hidden="true" />}
          </button>}
        </div>}
        {requestState === 'error' && <p className="ask-match-error" role="alert">{error}</p>}
      </div>
    </section>
  )
}
