// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChatPanel } from './ChatPanel.jsx'
import { saveAuthSession } from '../lib/authSession.js'

const fan = { id: 11, role: 'fan', name: 'Local fan' }
const message = (id, text = 'Six!', moderationStatus = 'approved', publicationId = id) => ({
  id, publicationId, matchId: 'demo', user: fan, text, moderationStatus, createdAt: new Date().toISOString(),
})
let root, node, api, receive, session, unsubscribe
const get = selector => node.querySelector(selector)
const input = () => get('textarea')
const submit = () => act(async () => get('.chat-compose').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
const advance = ms => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const display = (syncVersion = 0) => act(async () => {
  root.render(<ChatPanel matchId="demo" status="connected" syncVersion={syncVersion} session={session} apiClient={api} />)
})
const type = value => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input(), value)
  input().dispatchEvent(new Event('input', { bubbles: true }))
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.clear()
  saveAuthSession({ user: fan, token: 'local-token' })
  api = {
    getChatMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
    sendChatMessage: vi.fn().mockResolvedValue(message(1)),
    getChatStatus: vi.fn().mockResolvedValue([]),
  }
  unsubscribe = vi.fn()
  session = { subscribeChat: vi.fn(listener => { receive = listener; return unsubscribe }) }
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

describe('fan chat interactions', () => {
  it('sends on Enter, allows newlines and new drafts, and reconciles the socket echo without a success banner', async () => {
    const held = Promise.withResolvers()
    api.sendChatMessage.mockReturnValueOnce(held.promise)
    await display()
    await type('Six!')
    const enter = shiftKey => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey, bubbles: true, cancelable: true }))
    await act(async () => { expect(enter(true)).toBe(true) })
    expect(api.sendChatMessage).not.toHaveBeenCalled()
    await act(async () => { expect(enter(false)).toBe(false); enter(false) })
    expect(input().value).toBe('')
    expect(input().disabled).toBe(false)
    expect(node.textContent).toContain('Sending')
    expect(get('article')).toBeNull()
    await type('New draft')
    await act(async () => { receive(message(1)); held.resolve(message(1)) })
    expect(api.sendChatMessage).toHaveBeenCalledOnce()
    expect(input().value).toBe('New draft')
    expect(node.querySelectorAll('article')).toHaveLength(1)
    expect(node.textContent).not.toContain('Message sent.')
  })

  it('never shows the rejected payload and clears the friendly alert after three seconds', async () => {
    api.sendChatMessage.mockRejectedValueOnce({ status: 422, message: '{"error":"raw provider response"}' })
    await display()
    await type('draft to edit')
    await submit()
    expect(input().value).toBe('draft to edit')
    expect(get('[role=alert]').textContent).toBe('Your message violates our community guidelines. Please rephrase it.')
    expect(get('article')).toBeNull()
    await advance(3000)
    expect(get('[role=alert]')).toBeNull()
  })

  it('keeps a retry key after an ambiguous failure without overwriting a newer draft', async () => {
    const held = Promise.withResolvers()
    api.sendChatMessage.mockReturnValueOnce(held.promise)
    await display()
    await type('Six!')
    await submit()
    await type('another thought')
    await act(async () => { receive(message(1)); held.reject(new Error('private stack')) })
    expect(node.textContent).not.toContain('private stack')
    await act(async () => get('.chat-error button').click())
    const calls = api.sendChatMessage.mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[0][3].messageKey).toBeTruthy()
    expect(calls[1][3].messageKey).toBe(calls[0][3].messageKey)
    expect(input().value).toBe('another thought')
    expect(node.querySelectorAll('article')).toHaveLength(1)
  })

  it.each(['approved', 'rejected'])('keeps private pending state through dismissal and reports %s once', async decision => {
    api.sendChatMessage.mockResolvedValueOnce(message(4, 'private', 'pending'))
    api.getChatStatus.mockResolvedValueOnce([{ id: 4, moderationStatus: 'pending' }])
      .mockResolvedValueOnce([{ id: 4, moderationStatus: decision }])
    await display()
    await type('private')
    await submit()
    expect(node.textContent).toContain('Your message is awaiting moderator approval.')
    await advance(3000)
    expect(node.textContent).not.toContain('awaiting moderator approval')
    expect(node.textContent).toContain('1 pending')
    expect(get('article')).toBeNull()
    if (decision === 'approved') {
      await act(async () => { receive(message(4)); receive(message(4)) })
    }
    await advance(3000)
    expect(node.textContent).toContain(decision)
    expect(node.textContent).not.toContain('1 pending')
    expect(node.querySelectorAll('article')).toHaveLength(decision === 'approved' ? 1 : 0)
    await advance(6000)
    expect(node.textContent).not.toContain(decision)
    expect(api.getChatStatus).toHaveBeenCalledTimes(2)
  })

  it('counts down Retry-After and automatically unlocks sending', async () => {
    api.sendChatMessage.mockRejectedValueOnce({ status: 429, retryAfterSeconds: 4 })
    await display()
    await type('Six!')
    await submit()
    expect(node.textContent).toContain('4 seconds')
    await advance(3000)
    expect(node.textContent).toContain('1 second.')
    expect(get('.chat-compose button').disabled).toBe(true)
    await advance(1000)
    expect(get('.chat-compose button').disabled).toBe(false)
    expect(input().value).toBe('Six!')
  })

  it('recovers late approvals and messages overtaken by a live frame, preserving older pages', async () => {
    const newer = message(80, 'newer', 'approved', 9)
    const late = message(4, 'late', 'approved', 10)
    api.getChatMessages.mockResolvedValueOnce({ messages: [newer], hasMore: true })
      .mockResolvedValueOnce({ messages: [late], hasMore: false })
      .mockResolvedValueOnce({ messages: [message(50, 'older', 'approved', 6)], hasMore: false })
    await display()
    await act(async () => receive(message(81, 'live', 'approved', 11)))
    await display(2)
    expect(api.getChatMessages.mock.calls[1][1]).toMatchObject({ afterId: 9, published: true })
    await act(async () => get('.chat-load-older').click())
    expect(api.getChatMessages.mock.calls[2][1].beforeId).toBe(9)
    expect([...node.querySelectorAll('article p')].map(el => el.textContent)).toEqual(['older', 'newer', 'late', 'live'])
  })

  it('follows only when the reader is near the end and ignores other matches', async () => {
    await display()
    const list = get('.chat-history')
    Object.defineProperties(list, { scrollHeight: { value: 500 }, clientHeight: { value: 100 } })
    await act(async () => receive(message(1)))
    expect(list.scrollTop).toBe(500)
    list.scrollTop = 120
    await act(async () => { receive(message(2)); receive({ ...message(3), matchId: 'other' }) })
    expect(list.scrollTop).toBe(120)
    expect(node.querySelectorAll('article')).toHaveLength(2)
  })

  it('stops private polling on logout and expires a restored session without another request', async () => {
    const token = 'header.' + btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 5 })) + '.signature'
    saveAuthSession({ user: fan, token })
    api.sendChatMessage.mockResolvedValueOnce(message(7, 'private', 'pending'))
    await display()
    await type('private')
    await submit()
    await act(async () => get('.chat-signout').click())
    expect(input()).toBeNull()
    await advance(3000)
    expect(api.getChatStatus).not.toHaveBeenCalled()
    await act(async () => saveAuthSession({ user: fan, token }))
    expect(node.textContent).toContain('1 pending')
    await advance(2000)
    expect(input()).toBeNull()
    expect(localStorage.getItem('krikbuzz.auth-session')).toBeNull()
    await advance(5000)
    expect(api.getChatStatus).not.toHaveBeenCalled()
  })

  it('clears expired auth, private notices and subscriptions', async () => {
    api.sendChatMessage.mockRejectedValueOnce({ status: 401 })
    await display()
    await type('Six!')
    await submit()
    expect(input()).toBeNull()
    expect(node.textContent).toContain('session expired')
    expect(localStorage.getItem('krikbuzz.auth-session')).toBeNull()
    await act(async () => root.render(null))
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(api.getChatMessages.mock.calls[0][1].signal.aborted).toBe(true)
  })
})
