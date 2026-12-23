import { useCallback, useEffect, useRef, useState } from 'react'
import { LockKeyhole, MessageCircle, Send } from 'lucide-react'
import { api } from '../lib/api.js'
import { clearAuthSession, saveAuthSession, useAuthSession } from '../lib/authSession.js'
import { mergeChatMessages, recoverMissedChatMessages } from '../lib/chat.js'

const CHAT_PAGE_SIZE = 50
const CHAT_MESSAGE_LIMIT = 500

function formatMessageTime(value) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return 'Time unavailable'
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date)
}

function connectionLabel(status) {
  if (status === 'connected') return 'Live'
  if (status === 'reconnecting' || status === 'synchronizing' || status === 'connecting') return 'Reconnecting'
  return 'Disconnected'
}

export function ChatPanel({ matchId, status = 'disconnected', syncVersion = 0, session: matchSession, apiClient = api }) {
  const [authSession, setAuthSession] = useAuthSession()
  const [messages, setMessages] = useState([])
  const [initialLoading, setInitialLoading] = useState(true)
  const [historyError, setHistoryError] = useState('')
  const [hasOlder, setHasOlder] = useState(false)
  const [olderLoading, setOlderLoading] = useState(false)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const [sendSuccess, setSendSuccess] = useState('')
  const [pendingMessages, setPendingMessages] = useState([])
  const [moderationLoading, setModerationLoading] = useState(false)
  const [moderationLoadedKey, setModerationLoadedKey] = useState(null)
  const [moderationError, setModerationError] = useState('')
  const [moderationBusyId, setModerationBusyId] = useState(null)
  const [moderationSuccess, setModerationSuccess] = useState('')
  const [moderationHasOlder, setModerationHasOlder] = useState(false)
  const [moderationRefresh, setModerationRefresh] = useState(0)
  const moderationRequestKey = authSession?.user?.role === 'admin' && authSession.token
    ? `${matchId}:${authSession.token}:${moderationRefresh}`
    : ''
  const moderationQueueLoading = Boolean(moderationRequestKey && moderationLoadedKey !== moderationRequestKey)
  const [authMode, setAuthMode] = useState('login')
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState('')
  const cursorRef = useRef(0)
  const initialRequestRef = useRef(null)
  const latestMessagesRef = useRef(messages)
  const expandedHistoryRef = useRef(false)
  const lastSyncVersionRef = useRef(0)

  const acceptMessages = useCallback((incoming) => {
    if (!incoming.length) return
    for (const message of incoming) cursorRef.current = Math.max(cursorRef.current, message.id)
    setMessages((current) => {
      const next = mergeChatMessages(current, incoming, expandedHistoryRef.current ? Infinity : 300)
      latestMessagesRef.current = next
      return next
    })
  }, [])

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const initial = apiClient.getChatMessages(matchId, { limit: CHAT_PAGE_SIZE, signal: controller.signal })
    initialRequestRef.current = initial
    initial.then((page) => {
      if (!active) return
      acceptMessages(page.messages)
      setHasOlder(page.hasMore)
      setHistoryError('')
    }).catch((error) => {
      if (active && error?.name !== 'AbortError') setHistoryError(error.message || 'Chat history could not be loaded.')
    }).finally(() => {
      if (active) setInitialLoading(false)
    })
    return () => { active = false; controller.abort() }
  }, [acceptMessages, apiClient, matchId])

  useEffect(() => {
    let active = true
    if (authSession?.user?.role !== 'admin' || !authSession.token) {
      return undefined
    }
    apiClient.getPendingChatMessages(matchId, authSession.token)
      .then((page) => {
        if (!active) return
        setPendingMessages(page.messages)
        setModerationHasOlder(page.hasMore)
        setModerationError('')
      })
      .catch((error) => {
        if (!active) return
        if (error?.status === 401) {
          clearAuthSession()
          setAuthSession(null)
          setAuthError('Your moderator session expired. Sign in again to review messages.')
        }
        setModerationError(error.message || 'Pending messages could not be loaded.')
      })
      .finally(() => { if (active) setModerationLoadedKey(moderationRequestKey) })
    return () => { active = false }
  }, [apiClient, authSession?.token, authSession?.user?.role, matchId, moderationRefresh, moderationRequestKey, setAuthSession])

  useEffect(() => {
    if (!matchSession?.subscribeChat) return undefined
    return matchSession.subscribeChat((message) => {
      if (message.matchId === matchId) acceptMessages([message])
    })
  }, [acceptMessages, matchId, matchSession])

  const recoverMissedMessages = useCallback(async () => {
    try {
      await initialRequestRef.current?.catch(() => {})
      await recoverMissedChatMessages({ apiClient, matchId, afterId: cursorRef.current, onMessages: acceptMessages })
      setHistoryError('')
    } catch (error) {
      setHistoryError(error.message || 'Missed chat messages could not be recovered.')
    }
  }, [acceptMessages, apiClient, matchId])

  useEffect(() => {
    if (syncVersion <= lastSyncVersionRef.current) return
    lastSyncVersionRef.current = syncVersion
    void recoverMissedMessages()
  }, [recoverMissedMessages, syncVersion])

  async function loadOlder() {
    const oldestId = latestMessagesRef.current[0]?.id
    if (!oldestId || olderLoading) return
    setOlderLoading(true)
    setHistoryError('')
    try {
      const page = await apiClient.getChatMessages(matchId, { beforeId: oldestId, limit: CHAT_PAGE_SIZE })
      expandedHistoryRef.current = true
      acceptMessages(page.messages)
      setHasOlder(page.hasMore)
    } catch (error) {
      setHistoryError(error.message || 'Older chat messages could not be loaded.')
    } finally {
      setOlderLoading(false)
    }
  }

  async function submitAuth(event) {
    event.preventDefault()
    setAuthBusy(true)
    setAuthError('')
    const form = new FormData(event.currentTarget)
    const credentials = {
      email: String(form.get('email') || '').trim(),
      password: String(form.get('password') || ''),
    }
    if (authMode === 'signup') credentials.name = String(form.get('name') || '').trim()
    try {
      const result = authMode === 'signup' ? await apiClient.signup(credentials) : await apiClient.login(credentials)
      if (!['fan', 'admin'].includes(result.user.role)) {
        setAuthError('This account does not have access to match chat.')
        return
      }
      const next = { token: result.token, user: result.user }
      saveAuthSession(next)
      setAuthSession(next)
      setAuthError('')
    } catch (error) {
      setAuthError(error.message || 'Authentication failed. Try again.')
    } finally {
      setAuthBusy(false)
    }
  }

  async function sendMessage(event) {
    event.preventDefault()
    const messageText = text.trim()
    if (!authSession?.token || authSession.user.role !== 'fan' || !messageText || sending) return
    setSending(true)
    setSendError('')
    setSendSuccess('')
    try {
      const message = await apiClient.sendChatMessage(matchId, messageText, authSession.token)
      setText('')
      if (message.moderationStatus === 'approved') {
        acceptMessages([message])
        setSendSuccess('Message sent.')
      } else {
        setSendSuccess('Message sent for moderator review.')
      }
    } catch (error) {
      if (error?.status === 401) {
        clearAuthSession()
        setAuthSession(null)
        setSendError('Your session expired. Sign in again to send a message.')
      } else if (error?.status === 429) {
        const wait = error.retryAfterSeconds ? ` Try again in ${error.retryAfterSeconds} seconds.` : ' Please try again shortly.'
        setSendError(`You are sending messages too quickly.${wait}`)
      } else {
        setSendError(error.message || 'Message could not be sent. Please try again.')
      }
    } finally {
      setSending(false)
    }
  }

  async function loadOlderPending() {
    const beforeId = pendingMessages[0]?.id
    if (!beforeId || moderationLoading || !authSession?.token) return
    setModerationLoading(true)
    setModerationError('')
    try {
      const page = await apiClient.getPendingChatMessages(matchId, authSession.token, { beforeId })
      setPendingMessages((current) => [...page.messages, ...current.filter((message) => message.id >= beforeId)])
      setModerationHasOlder(page.hasMore)
    } catch (error) {
      setModerationError(error.message || 'Older pending messages could not be loaded.')
    } finally {
      setModerationLoading(false)
    }
  }

  async function moderateMessage(messageId, action) {
    if (!authSession?.token || authSession.user.role !== 'admin' || moderationBusyId !== null) return
    setModerationBusyId(messageId)
    setModerationError('')
    setModerationSuccess('')
    try {
      const message = await apiClient.moderateChatMessage(matchId, messageId, action, authSession.token)
      setPendingMessages((current) => current.filter((entry) => entry.id !== messageId))
      setModerationSuccess(action === 'approve' ? 'Message approved and published.' : 'Message rejected.')
      if (action === 'approve') acceptMessages([message])
    } catch (error) {
      if (error?.status === 401) {
        clearAuthSession()
        setAuthSession(null)
        setAuthError('Your moderator session expired. Sign in again to review messages.')
      }
      setModerationError(error.message || 'Moderation action failed.')
      if (error?.status === 409) setModerationRefresh((value) => value + 1)
    } finally {
      setModerationBusyId(null)
    }
  }

  return (
    <section className="chat-panel panel" aria-labelledby="chat-heading">
      <div className="section-heading chat-heading">
        <div><p className="eyebrow">MATCH CONVERSATION</p><h2 id="chat-heading"><MessageCircle size={18} aria-hidden="true" /> Fan chat</h2></div>
        <span className={`chat-connection chat-${status === 'connected' ? 'live' : 'offline'}`}><span aria-hidden="true" /> {connectionLabel(status)}</span>
      </div>
      {status !== 'connected' && <p className="chat-connection-note" role="status">Live chat is reconnecting. Persisted messages will be recovered automatically.</p>}

      <div className="chat-history" aria-live="polite" aria-label="Match chat messages">
        {hasOlder && <button className="chat-load-older" type="button" disabled={olderLoading || initialLoading} onClick={loadOlder}>{olderLoading ? 'Loading older messages…' : 'Load older messages'}</button>}
        {initialLoading && messages.length === 0 && <p className="chat-state" role="status">Loading chat…</p>}
        {!initialLoading && !historyError && messages.length === 0 && <p className="chat-state">No messages yet. Start the match conversation.</p>}
        {messages.map((message) => <article className="chat-message" key={message.id}>
          <div className="chat-message-meta"><strong>{message.user.name}</strong><time dateTime={message.createdAt}>{formatMessageTime(message.createdAt)}</time></div>
          <p>{message.text}</p>
        </article>)}
      </div>
      {historyError && <p className="chat-error" role="status">{historyError} <button type="button" onClick={() => void recoverMissedMessages()}>Retry</button></p>}

      {authSession?.user?.role === 'fan' ? <form className="chat-compose" onSubmit={sendMessage}>
        <label className="sr-only" htmlFor="match-chat-message">Your message</label>
        <textarea id="match-chat-message" value={text} maxLength={CHAT_MESSAGE_LIMIT} rows={2} placeholder="Share a thought about the match…" onChange={(event) => { const value = event.target.value; setText(value); setSendError(value.length > 0 && !value.trim() ? 'Message cannot be blank.' : ''); setSendSuccess('') }} />
        <div className="chat-compose-footer"><span>{text.length}/{CHAT_MESSAGE_LIMIT}</span><button type="submit" disabled={sending || !text.trim()}><Send size={14} aria-hidden="true" /> {sending ? 'Sending…' : 'Send'}</button></div>
      </form> : authSession?.user?.role === 'admin' ? <section className="chat-moderation" aria-labelledby="chat-moderation-heading">
        <div className="chat-moderation-heading"><h3 id="chat-moderation-heading">Pending messages</h3><button type="button" onClick={() => setModerationRefresh((value) => value + 1)} disabled={moderationQueueLoading || moderationLoading}>Refresh</button></div>
        {moderationQueueLoading && pendingMessages.length === 0 && <p className="chat-state" role="status">Loading pending messages…</p>}
        {!moderationQueueLoading && !moderationLoading && !moderationError && pendingMessages.length === 0 && <p className="chat-state">No messages are waiting for review.</p>}
        {pendingMessages.map((message) => <article className="chat-pending-message" key={message.id}>
          <div className="chat-message-meta"><strong>{message.user.name}</strong><time dateTime={message.createdAt}>{formatMessageTime(message.createdAt)}</time></div>
          <p>{message.text}</p>
          <div className="chat-moderation-actions">
            <button type="button" disabled={moderationBusyId !== null} onClick={() => void moderateMessage(message.id, 'approve')}>{moderationBusyId === message.id ? 'Saving…' : 'Approve'}</button>
            <button type="button" className="chat-reject-button" disabled={moderationBusyId !== null} onClick={() => void moderateMessage(message.id, 'reject')}>{moderationBusyId === message.id ? 'Saving…' : 'Reject'}</button>
          </div>
        </article>)}
        {moderationHasOlder && <button className="chat-load-older" type="button" disabled={moderationLoading} onClick={() => void loadOlderPending()}>{moderationLoading ? 'Loading…' : 'Load older pending messages'}</button>}
        {moderationError && <p className="chat-error" role="alert">{moderationError} <button type="button" onClick={() => setModerationRefresh((value) => value + 1)}>Retry</button></p>}
        {moderationSuccess && <p className="chat-success" role="status">{moderationSuccess}</p>}
      </section> : <details className="chat-auth">
        <summary><LockKeyhole size={14} aria-hidden="true" /> Sign in to join the chat</summary>
        <div className="auth-mode-switch" role="group" aria-label="Chat account action">
          <button type="button" aria-pressed={authMode === 'login'} onClick={() => { setAuthMode('login'); setAuthError('') }}>Sign in</button>
          <button type="button" aria-pressed={authMode === 'signup'} onClick={() => { setAuthMode('signup'); setAuthError('') }}>Create account</button>
        </div>
        <form className="chat-auth-form" onSubmit={submitAuth}>
          {authMode === 'signup' && <label>Name<input name="name" autoComplete="name" maxLength="80" required /></label>}
          <label>Email<input name="email" type="email" autoComplete="email" maxLength="254" required /></label>
          <label>Password<input name="password" type="password" autoComplete={authMode === 'signup' ? 'new-password' : 'current-password'} minLength={authMode === 'signup' ? 8 : 1} maxLength="128" required /></label>
          <button type="submit" disabled={authBusy}>{authBusy ? 'Please wait…' : authMode === 'signup' ? 'Create account' : 'Sign in'}</button>
        </form>
      </details>}
      {authError && <p className="chat-error" role="alert">{authError}</p>}
      {sendError && <p className="chat-error" role="alert">{sendError}</p>}
      {sendSuccess && <p className="chat-success" role="status">{sendSuccess}</p>}
      {['fan', 'admin'].includes(authSession?.user?.role) && <button className="chat-signout" type="button" onClick={() => { clearAuthSession(); setAuthSession(null) }}>Sign out</button>}
    </section>
  )
}
