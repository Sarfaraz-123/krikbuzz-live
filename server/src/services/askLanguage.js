// Only complete, unambiguous phrases are aliases. Never translate statistics,
// strip an unknown player's name or send the transcript to another provider.
const intents = [
  [/^(?:स्कोर|score)(?: (?:क्या|कितना|kya|kitna)(?: (?:है|hai))?| बताओ| batao)?$/, 'current score'],
  [/^(?:कितने रन बने|kitne run bane)(?: हैं| hai| hain)?$/, 'current score'],
  [/^(?:टॉप स्कोरर|top scorer) (?:कौन|kaun)(?: है| hai)?$/, 'top scorer'],
  [/^(?:सबसे (?:ज्यादा|ज़्यादा|अधिक) रन किसने (?:बनाए|बनाये)|sabse (?:zyada|jyada) runs? kisne banaye)(?: हैं| hai| hain)?$/, 'top scorer'],
  [/^(?:लक्ष्य|टारगेट|target)(?: (?:क्या|कितना|kya|kitna)(?: है| hai)?| बताओ| batao)?$/, 'target'],
  [/^(?:कितने विकेट (?:गिरे|हुए)|kitne wickets? (?:gire|hue))(?: हैं| hai| hain)?$/, 'wickets lost'],
  [/^(?:कितने ओवर हुए|kitne overs? hue)(?: हैं| hai| hain)?$/, 'overs'],
  [/^(?:कितनी (?:गेंदें|गेंदे|बॉल) (?:बाकी|बची)|kitni (?:balls?|gende) (?:baki|baaki|bachi))(?: है| हैं| hai| hain)?$/, 'remaining balls'],
  [/^(?:रन रेट|run rate)(?: (?:क्या|कितना|kya|kitna)(?: है| hai)?)?$/, 'run rate'],
  [/^(?:जरूरी|ज़रूरी|आवश्यक|रिक्वायर्ड|required) (?:रन रेट|run rate)(?: (?:क्या|कितना|kya|kitna)(?: है| hai)?)?$/, 'required run rate'],
  [/^(?:बॉलिंग फिगर्स|गेंदबाजी के आंकड़े|bowling figures)(?: दिखाओ| बताओ| dikhao| batao)?$/, 'bowling figures'],
  [/^(?:(?:मैच|match) )?(?:कौन जीता|किसने जीता|kaun jeeta|kisne jeeta)$/, 'match result'],
]

const teamNames = new Map([
  ['इंडिया', 'India'], ['भारत', 'India'], ['bharat', 'India'], ['india', 'India'],
  ['ऑस्ट्रेलिया', 'Australia'], ['australia', 'Australia'],
])

export function matchQuestion(question, facts) {
  const phrase = question.normalize('NFC').toLowerCase().replace(/[.?!।]+$/u, '').trim().replace(/\s+/g, ' ')
  const hindi = /\p{Script=Devanagari}/u.test(phrase)
  const hinglish = /\b(?:kya|kitna|kitne|kitni|kaun|kisne|batao|dikhao|hai|hain|jeeta)\b/.test(phrase)
  if (!hindi && !hinglish) return question
  const subject = phrase.replace(/^(?:अभी का |अभी |आज का |मैच का |इस मैच का |abhi ka |abhi |match ka )/, '')
  const named = subject.match(/^(\S+) (?:का|की|के|ka|ki|ke) (.+)$/)
  const intent = intents.find(([pattern]) => pattern.test(named?.[2] ?? subject))?.[1]
  if (!intent || !named) return intent ?? null

  // Unknown subjects must never silently become a general match question.
  const team = teamNames.get(named[1])
  if (!team || ![facts.teamA, facts.teamB].some(entry => entry?.name === team)) return null
  return team + ' ' + intent
}
