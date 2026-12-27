import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { LockKeyhole, MessageCircle } from 'lucide-react'
import { api } from '../lib/api.js'
import { clearAuthSession, saveAuthSession, useAuthSession } from '../lib/authSession.js'
import { ChatComposer } from './ChatComposer.jsx'
import { chatPosition, mergeChatMessages, recoverMissedChatMessages } from '../lib/chat.js'

const CHAT_PAGE_SIZE = 50
const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

function formatMessageTime(value) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return 'Time unavailable'
  return timeFormatter.format(date)
}

function connectionLabel(status) {
  if (status === 'connected') return 'Live'
  if (status === 'reconnecting' || status === 'synchronizing' || status === 'connecting') return 'Reconnecting'
  return 'Disconnected'
}

export const ChatPanel = memo(function ChatPanel({ matchId, status = 'disconnected', syncVersion = 0, session: matchSession, offline = false, apiClient = api }) {
  const [authSession, setAuthSession] = useAuthSession()
  const [messages, setMessages] = useState([])
  const [initialLoading, setInitialLoading] = useState(true)
  const [historyError, setHistoryError] = useState('')
  const [hasOlder, setHasOlder] = useState(false)
  const [olderLoading, setOlderLoading] = useState(false)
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

  const historyRef = useRef(null)
  const anchorRef = useRef(null)
  const recoveryRef = useRef(null)
  const expire = useCallback(() => {
    clearAuthSession()
    setAuthSession(null)
    setAuthError('Your session expired. Sign in again to continue.')
  }, [setAuthSession])

  const acceptMessages = useCallback((incoming, older = false) => {
    if (!incoming.length) return
    const current = latestMessagesRef.current
    const next = mergeChatMessages(current, incoming, expandedHistoryRef.current ? Infinity : 300)
    if (next === current) return
    const list = historyRef.current
    if (list && !anchorRef.current) {
      const nearEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 48
      const first = list.querySelector('article')
      anchorRef.current = older && first
        ? { first, top: first.getBoundingClientRect().top }
        : { follow: nearEnd || !current.length || !list.clientHeight }
    }
    if (current.length + incoming.length > 300 && !expandedHistoryRef.current) setHasOlder(true)
    latestMessagesRef.current = next
    setMessages(next)
  }, [])

  useLayoutEffect(() => {
    const list = historyRef.current
    const anchor = anchorRef.current
    anchorRef.current = null
    if (!list) return
    if (anchor?.follow) list.scrollTop = list.scrollHeight
    else if (anchor?.first?.isConnected) list.scrollTop += anchor.first.getBoundingClientRect().top - anchor.top
  }, [messages])

  useEffect(() => {
    const list = historyRef.current
    if (!list || typeof ResizeObserver === 'undefined') return undefined
    let visible = Boolean(list.clientHeight)
    const observer = new ResizeObserver(() => {
      if (!visible && list.clientHeight) list.scrollTop = list.scrollHeight
      visible = Boolean(list.clientHeight)
    })
    observer.observe(list)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    initialRequestRef.current = apiClient.getChatMessages(matchId, { published: true, limit: CHAT_PAGE_SIZE, signal })
      .then(page => {
        if (signal.aborted) return
        cursorRef.current = chatPosition(page.messages.at(-1) ?? { id: 0 })
        acceptMessages(page.messages)
        setHasOlder(page.hasMore)
        setHistoryError('')
      }).catch(() => {
        if (!signal.aborted) setHistoryError('Chat history could not be loaded.')
      }).finally(() => {
        if (!signal.aborted) setInitialLoading(false)
      })
    return () => { controller.abort(); recoveryRef.current?.abort() }
  }, [acceptMessages, apiClient, matchId])

  useEffect(() => {
    if (!moderationSuccess) return undefined
    const timer = setTimeout(() => setModerationSuccess(''), 3000)
    return () => clearTimeout(timer)
  }, [moderationSuccess])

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
        setModerationError('Pending messages could not be loaded.')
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
    if (offline) return
    recoveryRef.current?.abort()
    const controller = new AbortController()
    recoveryRef.current = controller
    const { signal } = controller
    try {
      await initialRequestRef.current
      if (signal.aborted) return
      // Only complete REST pages advance this cursor. A newer socket frame
      // can arrive before the missed page or before an old post is approved.
      await recoverMissedChatMessages({
        apiClient, matchId, afterId: cursorRef.current, published: true, signal,
        onMessages: page => {
          if (signal.aborted) return
          acceptMessages(page)
          cursorRef.current = chatPosition(page.at(-1))
        },
      })
      if (!signal.aborted) setHistoryError('')
    } catch {
      if (!signal.aborted) setHistoryError('Missed chat messages could not be recovered.')
    }
  }, [acceptMessages, apiClient, matchId, offline])

  useEffect(() => {
    if (syncVersion <= lastSyncVersionRef.current) return
    lastSyncVersionRef.current = syncVersion
    void recoverMissedMessages()
  }, [recoverMissedMessages, syncVersion])

  async function loadOlder() {
    if (offline) return
    const oldestId = latestMessagesRef.current.length && chatPosition(latestMessagesRef.current[0])
    if (!oldestId || olderLoading) return
    setOlderLoading(true)
    setHistoryError('')
    try {
      const page = await apiClient.getChatMessages(matchId, { beforeId: oldestId, limit: CHAT_PAGE_SIZE, published: true })
      expandedHistoryRef.current = true
      acceptMessages(page.messages, true)
      setHasOlder(page.hasMore)
    } catch {
      setHistoryError('Older chat messages could not be loaded.')
    } finally {
      setOlderLoading(false)
    }
  }

  async function submitAuth(event) {
    event.preventDefault()
    if (offline) return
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
      setAuthError(error.status === 409 ? 'This email is already registered.' : 'Authentication failed. Check your details and try again.')
    } finally {
      setAuthBusy(false)
    }
  }

  async function loadOlderPending() {
    if (offline) return
    const beforeId = pendingMessages[0]?.id
    if (!beforeId || moderationLoading || !authSession?.token) return
    setModerationLoading(true)
    setModerationError('')
    try {
      const page = await apiClient.getPendingChatMessages(matchId, authSession.token, { beforeId })
      setPendingMessages((current) => [...page.messages, ...current.filter((message) => message.id >= beforeId)])
      setModerationHasOlder(page.hasMore)
    } catch (error) {
      if (error.status === 401) expire()
      setModerationError('Older pending messages could not be loaded.')
    } finally {
      setModerationLoading(false)
    }
  }

  async function moderateMessage(messageId, action) {
    if (offline || !authSession?.token || authSession.user.role !== 'admin' || moderationBusyId !== null) return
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
      setModerationError(error.status === 409 ? 'Another moderator already reviewed this message.' : 'Moderation action failed.')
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
      {offline && <p className="chat-connection-note" role="status">Chat, sign-in and moderation actions are unavailable until you reconnect.</p>}

      <div ref={historyRef} className="chat-history" role="log" tabIndex={0} aria-live="polite" aria-label="Match chat messages">
        {hasOlder && <button className="chat-load-older" type="button" disabled={offline || olderLoading || initialLoading} onClick={loadOlder}>{olderLoading ? 'Loading older messages…' : 'Load older messages'}</button>}
        {initialLoading && messages.length === 0 && <p className="chat-state" role="status">Loading chat…</p>}
        {!initialLoading && !historyError && messages.length === 0 && <p className="chat-state">No messages yet. Start the match conversation.</p>}
        {messages.map((message) => <article className="chat-message" key={message.id}>
          <div className="chat-message-meta"><strong>{message.user.name}</strong><time dateTime={message.createdAt}>{formatMessageTime(message.createdAt)}</time></div>
          <p>{message.text}</p>
        </article>)}
      </div>
      {historyError && <p className="chat-error" role="status">{historyError} <button type="button" disabled={offline} onClick={() => void recoverMissedMessages()}>Retry</button></p>}
      {authSession?.user?.role === 'fan' ? <ChatComposer
        key={`${matchId}:${authSession.user.id}`} matchId={matchId} account={authSession}
        apiClient={apiClient} acceptMessages={acceptMessages} recover={recoverMissedMessages} expire={expire} offline={offline}
      /> : authSession?.user?.role === 'admin' ? <section className="chat-moderation" aria-labelledby="chat-moderation-heading">
        <div className="chat-moderation-heading"><h3 id="chat-moderation-heading">Pending messages</h3><button type="button" onClick={() => setModerationRefresh((value) => value + 1)} disabled={offline || moderationQueueLoading || moderationLoading}>Refresh</button></div>
        {moderationQueueLoading && pendingMessages.length === 0 && <p className="chat-state" role="status">Loading pending messages…</p>}
        {!moderationQueueLoading && !moderationLoading && !moderationError && pendingMessages.length === 0 && <p className="chat-state">No messages are waiting for review.</p>}
        {pendingMessages.map((message) => <article className="chat-pending-message" key={message.id}>
          <div className="chat-message-meta"><strong>{message.user.name}</strong><time dateTime={message.createdAt}>{formatMessageTime(message.createdAt)}</time></div>
          <p>{message.text}</p>
          <div className="chat-moderation-actions">
            <button type="button" disabled={offline || moderationBusyId !== null} onClick={() => void moderateMessage(message.id, 'approve')}>{moderationBusyId === message.id ? 'Saving…' : 'Approve'}</button>
            <button type="button" className="chat-reject-button" disabled={offline || moderationBusyId !== null} onClick={() => void moderateMessage(message.id, 'reject')}>{moderationBusyId === message.id ? 'Saving…' : 'Reject'}</button>
          </div>
        </article>)}
        {moderationHasOlder && <button className="chat-load-older" type="button" disabled={offline || moderationLoading} onClick={() => void loadOlderPending()}>{moderationLoading ? 'Loading…' : 'Load older pending messages'}</button>}
        {moderationError && <p className="chat-error" role="alert">{moderationError} <button type="button" disabled={offline} onClick={() => setModerationRefresh((value) => value + 1)}>Retry</button></p>}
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
          <button type="submit" disabled={offline || authBusy}>{authBusy ? 'Please wait…' : authMode === 'signup' ? 'Create account' : 'Sign in'}</button>
        </form>
      </details>}
      {authError && <p className="chat-error" role="alert">{authError}</p>}
      {['fan', 'admin'].includes(authSession?.user?.role) && <button className="chat-signout" type="button" onClick={() => { clearAuthSession(); setAuthSession(null) }}>Sign out</button>}
    </section>
  )
})
