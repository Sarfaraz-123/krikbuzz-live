// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AskMatchPanel } from './AskMatchPanel.jsx'
import { spokenAnswer } from '../lib/askSpeech.js'

const answer = 'India: 123/4 after 15.2 overs; run rate 8.02.'
const question = 'What is the score?'
let node, root, api, sessions, synthesis
class Recognition {
  start = vi.fn()
  stop = vi.fn()
  abort = vi.fn()
  constructor() { sessions.push(this) }
}
class Utterance {
  constructor(text) { this.text = text }
}
const get = selector => node.querySelector(selector)
const mic = '.ask-question button'
const action = '.ask-action'
const toggle = 'input[type=checkbox]'
const speaker = '.ask-match-answer button'
const field = () => get('input[type=text]')
const latest = () => sessions.at(-1)
const display = (matchId = 'demo') => act(async () => {
  root.render(<StrictMode><AskMatchPanel matchId={matchId} apiClient={api} /></StrictMode>)
})
const click = selector => act(async () => get(selector).click())
const type = value => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field(), value)
  field().dispatchEvent(new Event('input', { bubbles: true }))
})
const result = (transcript, isFinal = false) => Object.assign([{ transcript }], { isFinal })
const hear = (...results) => act(async () => latest().onresult({ results }))
const tick = ms => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const submit = () => get('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  sessions = []
  synthesis = {
    speak: vi.fn(), cancel: vi.fn(),
    getVoices: () => [{ lang: 'hi-IN' }, { lang: 'en-US' }, { lang: 'en-IN' }],
  }
  vi.stubGlobal('SpeechRecognition', Recognition)
  vi.stubGlobal('webkitSpeechRecognition', undefined)
  vi.stubGlobal('speechSynthesis', synthesis)
  vi.stubGlobal('SpeechSynthesisUtterance', Utterance)
  localStorage.clear()
  api = { askMatch: vi.fn().mockResolvedValue(answer) }
  node = document.createElement('div')
  document.body.appendChild(node)
  root = createRoot(node)
})
afterEach(async () => {
  await act(async () => root.unmount())
  node.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('voice input in Ask the Match', () => {
  it('waits for a click, replaces interim hypotheses, and submits edited text only once', async () => {
    const held = Promise.withResolvers()
    api.askMatch.mockReturnValueOnce(held.promise)
    await display()
    expect(sessions).toHaveLength(0)
    expect(get(toggle).checked).toBe(false)
    await act(async () => { get(mic).click(); get(mic).click() })
    expect(sessions).toHaveLength(1)
    expect(latest()).toMatchObject({ lang: 'en-IN', continuous: false, interimResults: true })
    expect(latest().start).toHaveBeenCalledOnce()
    expect(node.textContent).toContain('Listening...')
    await hear(result('What'), result('is the school'))
    await hear(result('What', true), result('is the score'))
    expect(field().value).toBe('What is the score')
    await act(async () => { submit() })
    expect(api.askMatch).not.toHaveBeenCalled()
    await hear(result('What', true), result('is the score?', true))
    expect(field().readOnly).toBe(false)
    expect(field().value).toBe(question)
    expect(api.askMatch).not.toHaveBeenCalled()
    const edited = 'What is the current score?'
    await type(edited)
    await act(async () => { submit(); submit() })
    expect(api.askMatch).toHaveBeenCalledExactlyOnceWith('demo', edited, { signal: expect.any(AbortSignal) })
    await act(async () => held.resolve(answer))
    expect(get('.ask-match-answer p').textContent).toBe(answer)
    expect(synthesis.speak).not.toHaveBeenCalled()
  })

  it.each(['manual', 'speechend'])('keeps the final transcript after %s stop', async mode => {
    await display()
    await type('What is')
    await click(mic)
    await hear(result('the school'))
    if (mode === 'manual') await click(mic)
    else await act(async () => latest().onspeechend())
    expect(latest().stop).toHaveBeenCalledOnce()
    await hear(result('the score?', true))
    expect(field().value).toBe(question)
    await tick(15000)
    expect(field().value).toBe(question)
    expect(api.askMatch).not.toHaveBeenCalled()
  })

  it('keeps the last interim text if stop completes without a final event', async () => {
    await display()
    await click(mic)
    await hear(result('Target?'))
    await click(mic)
    await tick(1000)
    expect(field().value).toBe('Target?')
    expect(field().readOnly).toBe(false)
  })

  it('cancels and restores the exact draft, ignoring callbacks from the old session', async () => {
    await display()
    await type('Draft ')
    await click(mic)
    const stale = latest().onresult
    await hear(result('late'))
    await click(action)
    expect(latest().abort).toHaveBeenCalledOnce()
    expect(field().value).toBe('Draft ')
    await click(mic)
    await act(async () => {
      stale({ results: [result('stale', true)] })
      get(mic).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(field().value).toBe('Draft ')
    expect(api.askMatch).not.toHaveBeenCalled()
  })

  it.each([
    ['not-allowed', 'access is blocked'], ['audio-capture', 'Microphone unavailable'],
    ['network', 'lost its connection'], ['no-speech', 'No speech detected'],
    ['language-not-supported', 'language is unavailable'],
  ])('restores the draft and permits retry on %s', async (error, message) => {
    await display()
    await type('My draft')
    await click(mic)
    await hear(result('partial'))
    await act(async () => latest().onerror({ error, message: 'private browser detail' }))
    expect(field().value).toBe('My draft')
    expect(node.textContent).toContain(message)
    expect(node.textContent).not.toContain('private browser detail')
    await click(mic)
    expect(sessions).toHaveLength(2)
    expect(node.textContent).not.toContain(message)
  })

  it('discards empty results and times out after 15 seconds without submitting', async () => {
    await display()
    await type('draft')
    await click(mic)
    await hear(result('  ', true))
    expect(node.textContent).toContain('No speech detected')
    await click(mic)
    await hear(result('unfinished'))
    await tick(14999)
    expect(field().readOnly).toBe(true)
    await tick(1)
    expect(node.textContent).toContain('timed out')
    expect(field().value).toBe('draft')
    expect(latest().abort).toHaveBeenCalledOnce()
    expect(api.askMatch).not.toHaveBeenCalled()
  })

  it('keeps the draft intact when dictation would exceed 300 characters', async () => {
    await display()
    await type('draft')
    await click(mic)
    await hear(result('a'.repeat(300), true))
    expect(field().value).toBe('draft')
    expect(node.textContent).toContain('too long')
    expect(api.askMatch).not.toHaveBeenCalled()
  })

  it('uses the prefixed API and persists only the language across match changes', async () => {
    vi.stubGlobal('SpeechRecognition', undefined)
    vi.stubGlobal('webkitSpeechRecognition', Recognition)
    await display()
    await act(async () => {
      get('select').value = 'hi-IN'
      get('select').dispatchEvent(new Event('change', { bubbles: true }))
    })
    await display('second')
    expect(get('select').value).toBe('hi-IN')
    await click(mic)
    expect(latest().lang).toBe('hi-IN')
    await hear(result('स्कोर क्या है?', true))
    await click(action)
    expect(api.askMatch).toHaveBeenCalledWith('second', 'स्कोर क्या है?', expect.any(Object))
    expect(localStorage.length).toBe(1)
    expect(localStorage.getItem(localStorage.key(0))).toBe('hi-IN')
    await click(speaker)
    expect(synthesis.speak.mock.calls[0][0].voice.lang).toBe('en-IN')
  })

  it('keeps typing, suggestions and submission working without either speech API', async () => {
    vi.stubGlobal('SpeechRecognition', undefined)
    vi.stubGlobal('speechSynthesis', undefined)
    await display()
    expect(get(mic).disabled).toBe(true)
    expect(get(toggle).disabled).toBe(true)
    expect(node.textContent).toContain('Voice input is unavailable')
    expect(node.textContent).toContain('Spoken answers are unavailable')
    await type('  ' + question + '  ')
    await click(action)
    expect(api.askMatch).toHaveBeenCalledWith('demo', question, expect.any(Object))
    expect(node.textContent).toContain(answer)
    await click('.ask-match-suggestions button')
    expect(api.askMatch).toHaveBeenCalledTimes(2)
  })

  it('aborts when hidden, when the match changes and on unmount', async () => {
    await display()
    await click(mic)
    await act(async () => window.dispatchEvent(new Event('pagehide')))
    expect(latest().abort).toHaveBeenCalledOnce()
    await click(mic)
    const old = latest()
    await display('another')
    expect(old.abort).toHaveBeenCalledOnce()
    expect(old.onresult).toBeNull()
    await click(mic)
    await act(async () => root.render(null))
    expect(latest().abort).toHaveBeenCalledOnce()
    expect(latest().onerror).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('spoken match answers', () => {
  it('uses cricket phrasing for playback only and stops before recording', async () => {
    await display()
    await click('.ask-match-suggestions button')
    await click(speaker)
    const utterance = synthesis.speak.mock.calls[0][0]
    expect(utterance.text).toBe('India: 123 for 4 wickets after 15 overs and 2 balls; run rate 8.02.')
    expect(utterance.lang).toBe('en-IN')
    expect(get('.ask-match-answer p').textContent).toBe(answer)
    await click(speaker)
    expect(synthesis.cancel).toHaveBeenCalledOnce()
    await click(speaker)
    await click(mic)
    expect(synthesis.cancel).toHaveBeenCalledTimes(2)
    expect(get(speaker).disabled).toBe(true)
    expect(api.askMatch).toHaveBeenCalledOnce()
    expect(spokenAnswer('O 0.1, R 1, W 0, ECO 6.00.')).toBe('1 ball, 1 run, 0 wickets, economy 6.00.')
    expect(spokenAnswer('10/0 after 1.0 overs')).toBe('10 for no wickets after 1 over')
  })

  it('plays only when enabled, cancels previous speech and ignores stale events', async () => {
    await display()
    await click(toggle)
    await click('.ask-match-suggestions button')
    const staleEnd = synthesis.speak.mock.calls[0][0].onend
    await click('.ask-match-suggestions button')
    await act(async () => staleEnd())
    expect(synthesis.speak).toHaveBeenCalledTimes(2)
    expect(synthesis.cancel).toHaveBeenCalledOnce()
    expect(get(speaker).title).toBe('Stop reading answer')
    await click(toggle)
    expect(synthesis.cancel).toHaveBeenCalledTimes(2)
    await click(speaker)
    await act(async () => root.render(null))
    expect(synthesis.cancel).toHaveBeenCalledTimes(3)
  })

  it('recovers from playback errors without exposing browser details', async () => {
    await display()
    await click('.ask-match-suggestions button')
    await click(speaker)
    await act(async () => synthesis.speak.mock.calls[0][0].onerror({ error: 'private details' }))
    expect(node.textContent).toContain('Could not play')
    expect(node.textContent).not.toContain('private details')
    await click(speaker)
    await act(async () => synthesis.speak.mock.calls[1][0].onend())
    expect(get(speaker).title).toBe('Read answer aloud')
  })

  it('never reads errors or internal responses', async () => {
    api.askMatch.mockRejectedValueOnce(Object.assign(new Error('private details'), { status: 429 }))
      .mockResolvedValueOnce('{"moderationStatus":"pending"}')
    await display()
    await click(toggle)
    await click('.ask-match-suggestions button')
    expect(node.textContent).toContain('Too many questions')
    await click('.ask-match-suggestions button')
    expect(node.textContent).not.toContain('private details')
    expect(get(speaker)).toBeNull()
    expect(synthesis.speak).not.toHaveBeenCalled()
  })

  it('aborts a pending Ask request on navigation and never reads its late response', async () => {
    const held = Promise.withResolvers()
    api.askMatch.mockReturnValueOnce(held.promise)
    await display()
    await click(toggle)
    await click('.ask-match-suggestions button')
    const { signal } = api.askMatch.mock.calls[0][2]
    await display('next')
    expect(signal.aborted).toBe(true)
    await act(async () => held.resolve(answer))
    expect(synthesis.speak).not.toHaveBeenCalled()
    expect(node.textContent).not.toContain(answer)
  })
})
