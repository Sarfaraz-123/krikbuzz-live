import { useCallback, useEffect, useRef, useState } from 'react'
import { answerUtterance, recognitionEngine, recognitionFeedback, savedLanguage, saveLanguage } from './askSpeech.js'

const playbackError = 'Spoken answers are unavailable. You can still read the answer below.'

function release(session) {
  clearTimeout(session.deadline)
  clearTimeout(session.finalWait)
  const engine = session.engine
  engine.onresult = engine.onspeechend = engine.onend = engine.onnomatch = engine.onerror = null
  try { engine.abort() } catch { /* Already stopped. */ }
}

export function useAskVoice(panel, setQuestion) {
  const [language, setLanguage] = useState(savedLanguage)
  const [listening, setListening] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [readAloud, setReadAloud] = useState(false)
  const auto = useRef(false)
  const recording = useRef(null)
  const playing = useRef(null)
  const hidden = useRef(false)
  const canListen = typeof recognitionEngine() === 'function'
  const canSpeak = typeof globalThis.SpeechSynthesisUtterance === 'function' &&
    typeof globalThis.speechSynthesis?.speak === 'function' && typeof globalThis.speechSynthesis?.cancel === 'function'

  const stopPlayback = useCallback(() => {
    const utterance = playing.current
    if (!utterance) return
    playing.current = null
    utterance.onend = utterance.onerror = null
    setSpeaking(false)
    try { globalThis.speechSynthesis.cancel() } catch { /* Keep the text form usable. */ }
  }, [])

  function play(answer) {
    if (!canSpeak || recording.current || hidden.current || document.hidden) return
    stopPlayback()
    setFeedback('')
    try {
      const synthesis = globalThis.speechSynthesis
      const utterance = answerUtterance(answer, synthesis)
      playing.current = utterance
      const finish = failed => {
        if (playing.current !== utterance) return
        playing.current = null
        utterance.onend = utterance.onerror = null
        setSpeaking(false)
        if (failed) setFeedback('Could not play this answer. Try the speaker button again.')
      }
      utterance.onend = () => finish(false)
      utterance.onerror = () => finish(true)
      setSpeaking(true)
      synthesis.speak(utterance)
    } catch {
      stopPlayback()
      setFeedback(playbackError)
    }
  }

  const cancel = useCallback(() => {
    const session = recording.current
    if (!session) return
    recording.current = null
    release(session)
    setQuestion(session.draft)
    setListening(false)
    setFeedback('')
  }, [setQuestion])

  function start(draft) {
    const Engine = recognitionEngine()
    if (!Engine || recording.current) return
    stopPlayback()
    setFeedback('')
    let engine
    try {
      engine = new Engine()
    } catch (error) {
      setFeedback(recognitionFeedback(error?.name))
      return
    }
    const session = { engine, draft, text: '', stopping: false }
    recording.current = session
    const active = () => recording.current === session
    const combined = () => [draft.trimEnd(), session.text].filter(Boolean).join(' ')
    function finish(error) {
      if (!active()) return
      recording.current = null
      release(session)
      setListening(false)
      if (error || !session.text) {
        setQuestion(draft)
        setFeedback(recognitionFeedback(error || 'no-speech'))
      } else if (combined().length > 300) {
        setQuestion(draft)
        setFeedback('That question is too long. Try a shorter phrase within 300 characters.')
      } else {
        setQuestion(combined())
      }
    }

    // stop() can deliver its final transcript after speechend. Bound that wait
    // in case the browser never emits an end event.
    session.stop = () => {
      if (!active() || session.stopping) return
      session.stopping = true
      session.finalWait = setTimeout(() => finish(), 1000)
      try { engine.stop() } catch { finish() }
    }
    try {
      engine.lang = language
      engine.continuous = false
      engine.interimResults = true
      engine.onresult = event => {
        if (!active()) return
        // The list is a snapshot. Interim results can change or disappear.
        const results = Array.from(event.results)
        session.text = results.map(result => result[0]?.transcript?.trim()).filter(Boolean).join(' ')
        setQuestion(session.text ? combined().slice(0, 300) : draft)
        if (results.length && results.every(result => result.isFinal)) finish()
      }
      engine.onspeechend = session.stop
      engine.onend = () => finish()
      engine.onnomatch = () => finish('no-speech')
      engine.onerror = event => finish(event?.error || 'interrupted')
      session.deadline = setTimeout(() => finish('timeout'), 15000)
      setListening(true)
      engine.start()
    } catch (error) { finish(error?.name || 'interrupted') }
  }

  useEffect(() => {
    function interrupt() {
      cancel()
      stopPlayback()
    }
    function visibility() {
      if (document.hidden) interrupt()
    }
    // On mobile the match tabs hide the panel without unmounting it.
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(([entry]) => {
      hidden.current = entry.contentRect.width === 0
      if (hidden.current) interrupt()
    }) : null
    observer?.observe(panel.current)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', interrupt)
    return () => {
      observer?.disconnect()
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', interrupt)
      interrupt()
    }
  }, [cancel, panel, stopPlayback])

  return {
    language, canListen, canSpeak, listening, speaking, readAloud, feedback,
    changeLanguage(value) { setLanguage(value); saveLanguage(value); setFeedback('') },
    changeReadAloud(value) {
      auto.current = value
      setReadAloud(value)
      if (!value) stopPlayback()
    },
    start, stop: () => recording.current?.stop(), cancel,
    beforeAsk() {
      if (recording.current) return false
      stopPlayback()
      setFeedback('')
      return true
    },
    onAnswer(answer) { if (auto.current) play(answer) },
    togglePlayback(answer) { if (playing.current) stopPlayback(); else play(answer) },
  }
}
