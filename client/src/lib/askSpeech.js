const languageKey = 'krikbuzz.ask.language'

export function savedLanguage() {
  try { return localStorage.getItem(languageKey) === 'hi-IN' ? 'hi-IN' : 'en-IN' }
  catch { return 'en-IN' }
}

export function saveLanguage(value) {
  try { localStorage.setItem(languageKey, value) } catch { /* Storage can be unavailable in private tabs. */ }
}

export function recognitionEngine() {
  if (globalThis.isSecureContext === false) return null
  return globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition
}

export function recognitionFeedback(code) {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access is blocked. Allow it in your browser settings or type your question.'
    case 'audio-capture':
    case 'NotFoundError':
    case 'NotReadableError':
      return 'Microphone unavailable. Check your microphone and try again.'
    case 'no-speech':
      return 'No speech detected. Tap the microphone to try again.'
    case 'network':
      return 'Voice input lost its connection. Check your network and try again.'
    case 'language-not-supported':
      return 'This voice language is unavailable. Try another language or type instead.'
    case 'timeout':
      return 'Listening timed out after 15 seconds. Try again or type your question.'
    default:
      return 'Voice input could not start or was interrupted. Try again or type instead.'
  }
}

function quantity(value, unit) {
  return value + ' ' + unit + (Number(value) === 1 ? '' : 's')
}

function overs(_, whole, balls) {
  if (balls === '0') return quantity(whole, 'over')
  const rest = quantity(balls, 'ball')
  return whole === '0' ? rest : quantity(whole, 'over') + ' and ' + rest
}

// Only transform the spoken copy. Decimal run rates are not over notation.
export function spokenAnswer(answer) {
  return answer
    .replace(/\b(\d+)\/(10|\d)\b/g, (_, runs, wickets) =>
      runs + ' for ' + (wickets === '0' ? 'no wickets' : quantity(wickets, 'wicket')))
    .replace(/\b(\d+)\.([0-5]) overs?\b/gi, overs)
    .replace(/\bO (\d+)\.([0-5]), R (\d+), W (\d+), ECO (\d+(?:\.\d+)?)/g,
      (match, whole, balls, runs, wickets, economy) =>
        overs(match, whole, balls) + ', ' + quantity(runs, 'run') + ', ' + quantity(wickets, 'wicket') + ', economy ' + economy)
}

export function answerUtterance(answer, synthesis) {
  const utterance = new SpeechSynthesisUtterance(spokenAnswer(answer))
  // The current service returns English even when the question was in Hindi.
  const lang = /[\u0900-\u097f]/u.test(answer) && !/[a-z]{2,}/i.test(answer) ? 'hi-IN' : 'en-IN'
  const voices = synthesis.getVoices()
  const voice = voices.find(v => v.lang.toLowerCase().replace('_', '-') === lang.toLowerCase())
    ?? voices.find(v => v.lang.toLowerCase().split(/[-_]/)[0] === lang.slice(0, 2))
  if (voice) utterance.voice = voice
  utterance.lang = voice?.lang ?? lang
  return utterance
}
