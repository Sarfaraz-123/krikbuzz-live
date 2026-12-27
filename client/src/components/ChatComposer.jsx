import { useCallback, useEffect, useRef, useState } from 'react'
import { Send } from 'lucide-react'

const violation = 'Your message violates our community guidelines. Please rephrase it.'

function loadIds(key) {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(list) ? [...new Set(list.filter(id => Number.isSafeInteger(id) && id > 0))] : []
  } catch { return [] }
}

export function ChatComposer({ account, apiClient, matchId, acceptMessages, recover, expire, offline = false }) {
  const storageKey = `krikbuzz.pending.${account.user.id}.${matchId}`
  const [pending, setPending] = useState(() => loadIds(storageKey))
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [retry, setRetry] = useState(null)
  const [notice, setNotice] = useState(null)
  const [blockedUntil, setBlockedUntil] = useState(0)
  const [remaining, setRemaining] = useState(0)
  const request = useRef(null)
  const edit = useRef(0)
  const input = useRef(null)
  const notify = useCallback((text, error = false) => setNotice({ text, error }), [])

  useEffect(() => {
    if (!notice) return undefined
    const timer = setTimeout(() => setNotice(null), 3000)
    return () => clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    if (!blockedUntil) return undefined
    const tick = () => {
      const seconds = Math.max(0, Math.ceil((blockedUntil - Date.now()) / 1000))
      setRemaining(seconds)
      if (!seconds) setBlockedUntil(0)
    }
    const timer = setInterval(tick, 200)
    return () => clearInterval(timer)
  }, [blockedUntil])

  useEffect(() => () => {
    request.current?.abort()
    request.current = null
  }, [])

  // Store only identifiers for the current account. The authenticated status
  // endpoint never returns private text and polling stops with the last decision.
  useEffect(() => {
    try {
      if (pending.length) localStorage.setItem(storageKey, JSON.stringify(pending))
      else localStorage.removeItem(storageKey)
    } catch { /* Private browsing may only allow in-memory state. */ }
    if (!pending.length || offline) return undefined
    const controller = new AbortController()
    const { signal } = controller
    let timer
    let offset = 0
    async function check() {
      try {
        const ids = pending.slice(offset, offset + 50)
        offset = offset + 50 >= pending.length ? 0 : offset + 50
        const statuses = await apiClient.getChatStatus(matchId, ids, account.token, { signal })
        if (signal.aborted) return
        const final = statuses.filter(m => m.moderationStatus !== 'pending')
        if (final.length) {
          setPending(current => current.filter(id => !final.some(m => m.id === id)))
          const approved = final.filter(m => m.moderationStatus === 'approved').length
          const rejected = final.length - approved
          if (approved) void recover()
          if (final.length > 1) notify(`Moderator decisions: ${approved} approved, ${rejected} rejected.`, rejected > 0)
          else if (rejected) notify('A moderator rejected your message. Please rephrase it.', true)
          else notify('Your message was approved.')
          return
        }
      } catch (error) {
        if (signal.aborted) return
        if (error.status === 401) { expire(); return }
      }
      if (!signal.aborted) timer = setTimeout(check, 3000)
    }
    timer = setTimeout(check, 3000)
    return () => { clearTimeout(timer); controller.abort() }
  }, [account.token, apiClient, expire, matchId, notify, offline, pending, recover, storageKey])

  async function submit(attempt) {
    if (offline || request.current || blockedUntil > Date.now()) return
    const text = attempt?.text ?? draft.trim()
    if (!text) return
    const submitted = attempt ?? (retry?.text === text ? retry : { text, key: crypto.randomUUID() })
    const replacesDraft = !attempt || draft.trim() === text
    const version = edit.current
    if (replacesDraft) setDraft('')
    setNotice(null)
    if (retry?.key === submitted.key) setRetry(null)
    setSending(true)
    const controller = new AbortController()
    request.current = controller
    const timeout = setTimeout(() => controller.abort(), 8000)
    try {
      const message = await apiClient.sendChatMessage(matchId, text, account.token, {
        signal: controller.signal, messageKey: submitted.key,
      })
      if (request.current !== controller) return
      if (message.moderationStatus === 'approved') acceptMessages([message])
      else if (message.moderationStatus === 'pending') {
        setPending(ids => ids.includes(message.id) ? ids : [...ids, message.id])
        notify('Your message is awaiting moderator approval.')
      } else notify(violation, true)
    } catch (error) {
      if (request.current !== controller) return
      const canRestore = replacesDraft && edit.current === version
      if (canRestore) setDraft(text)
      if (error.status === 401) expire()
      else if (error.status === 422) {
        notify(violation, true)
        if (canRestore) input.current?.focus()
      } else if (error.status === 429) {
        const seconds = Math.ceil(error.retryAfterSeconds || 10)
        setBlockedUntil(Date.now() + seconds * 1000)
        setRemaining(seconds)
        if (!canRestore || attempt) setRetry(submitted)
      } else if ([400, 403, 409].includes(error.status)) {
        notify('Please check your message and try again.', true)
      } else {
        setRetry(submitted)
      }
    } finally {
      clearTimeout(timeout)
      if (request.current === controller) {
        request.current = null
        setSending(false)
      }
    }
  }

  return <>
    <form className="chat-compose" onSubmit={event => { event.preventDefault(); void submit() }}>
      <label className="sr-only" htmlFor="match-chat-message">Your message</label>
      <textarea ref={input} id="match-chat-message" value={draft} maxLength={500} rows={2}
        enterKeyHint="send" aria-describedby="chat-help" placeholder="Share a thought about the match…"
        onChange={event => { edit.current++; setDraft(event.target.value) }}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            if (!event.repeat) void submit()
          }
        }} />
      <span id="chat-help" className="sr-only">Enter sends. Shift and Enter start a new line.</span>
      <div className="chat-compose-footer">
        <span>{draft.length}/500{pending.length > 0 && ` · ${pending.length} pending`}</span>
        <button type="submit" disabled={offline || sending || remaining > 0 || !draft.trim()}>
          <Send size={14} aria-hidden="true" /> {sending ? 'Sending…' : 'Send'}
        </button>
      </div>
    </form>
    {sending && <p className="sr-only" role="status">Sending your message…</p>}
    {offline && <p className="chat-error" role="status">Reconnect to send or retry chat messages.</p>}
    {remaining > 0 && <p className="chat-error" role="status">Try again in {remaining} {remaining === 1 ? 'second' : 'seconds'}.</p>}
    {retry && <p className="chat-error" role="alert">Message delivery unconfirmed.{' '}
      <button type="button" disabled={offline || sending || remaining > 0} onClick={() => void submit(retry)}>Retry</button>
    </p>}
    {notice && <p className={notice.error ? 'chat-error' : 'chat-success'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </>
}
