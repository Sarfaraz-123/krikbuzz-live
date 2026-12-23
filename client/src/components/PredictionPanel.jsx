import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, LockKeyhole, Trophy } from 'lucide-react'
import { api } from '../lib/api.js'

const SESSION_KEY = 'krikbuzz.auth-session'
const BUCKETS = ['0-5', '6-10', '11+']

function readSession() {
  try {
    const storage = globalThis.localStorage
    const saved = storage?.getItem(SESSION_KEY)
    if (!saved) return null
    const value = JSON.parse(saved)
    if (typeof value?.token !== 'string' || !Number.isSafeInteger(value.user?.id) || typeof value.user.name !== 'string') return null
    return { token: value.token, user: value.user }
  } catch {
    return null
  }
}

function displayInnings(number) {
  return number === 1 ? '1st innings' : number === 2 ? '2nd innings' : `Innings ${number}`
}

export function PredictionPanel({
  match,
  balls = [],
  syncVersion = 0,
  leaderboardUpdate = null,
  apiClient = api,
}) {
  const [session, setSession] = useState(() => readSession())
  const [authMode, setAuthMode] = useState('login')
  const [authBusy, setAuthBusy] = useState(false)
  const [authError, setAuthError] = useState('')
  const [history, setHistory] = useState(null)
  const [historyError, setHistoryError] = useState('')
  const [leaderboardData, setLeaderboardData] = useState(null)
  const [leaderboardError, setLeaderboardError] = useState('')
  const [selected, setSelected] = useState(null)
  const [submittedSelection, setSubmittedSelection] = useState(null)
  const [submitBusy, setSubmitBusy] = useState(false)
  const [submitMessage, setSubmitMessage] = useState(null)
  const [expiredTargetKey, setExpiredTargetKey] = useState(null)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const latestMatchSeq = useRef(-1)

  const current = match?.scoreboard
  const matchId = match?.id
  const cycle = match?.currentCycle
  const inningsNumber = current?.number
  const currentOver = current ? Math.floor(current.legalBalls / 6) + 1 : null
  const currentOverStarted = currentOver !== null && balls.some((ball) =>
    ball.cycle === cycle && ball.innings === inningsNumber && ball.over === currentOver)
  const targetOver = currentOver === null ? null : currentOver + (currentOverStarted ? 1 : 0)
  const windowOpen = match?.status === 'live' && current?.status === 'live' && targetOver >= 1 && targetOver <= 20
  const targetKey = `${match?.id}:${cycle}:${inningsNumber}:${targetOver}`
  const predictionOpen = windowOpen && expiredTargetKey !== targetKey
  const socketLeaderboardIsNewer = Boolean(leaderboardUpdate?.matchId === matchId &&
    Array.isArray(leaderboardUpdate.leaderboard) && Number.isSafeInteger(leaderboardUpdate.lastSeq) &&
    (leaderboardData === null || leaderboardUpdate.lastSeq >= leaderboardData.requestSeq))
  const leaderboard = socketLeaderboardIsNewer ? leaderboardUpdate.leaderboard : leaderboardData?.rows ?? null

  const predictionForTarget = useMemo(() => history?.find((item) =>
    item.cycle === cycle && item.innings === inningsNumber && item.over === targetOver),
  [history, cycle, inningsNumber, targetOver])
  const selectedBucket = predictionForTarget?.bucket ?? (submittedSelection?.key === targetKey
    ? submittedSelection.bucket
    : selected?.key === targetKey ? selected.bucket : null)

  const clearSession = useCallback(() => {
    try { globalThis.localStorage?.removeItem(SESSION_KEY) } catch { /* Storage can be unavailable in private browsing. */ }
    setSession(null)
    setHistory(null)
    setSubmittedSelection(null)
    setAuthError('Your session expired. Sign in again to make a prediction.')
  }, [])

  const refreshHistory = useCallback(async (token = session?.token) => {
    if (!token) return
    try {
      const nextHistory = await apiClient.getPredictions(matchId, token)
      setHistory(nextHistory)
      setHistoryError('')
    } catch (error) {
      if (error?.status === 401) clearSession()
      else setHistoryError(error.message || 'Prediction history could not be loaded.')
    }
  }, [apiClient, clearSession, matchId, session?.token])

  useEffect(() => {
    latestMatchSeq.current = match?.lastSeq ?? -1
  }, [match?.lastSeq])

  useEffect(() => {
    let active = true
    if (!matchId) return undefined
    const requestSeq = latestMatchSeq.current
    apiClient.getLeaderboard(matchId).then((rows) => {
      if (active) {
        setLeaderboardData({ requestSeq, rows })
        setLeaderboardError('')
      }
    }).catch((error) => {
      if (active) setLeaderboardError(error.message || 'Leaderboard could not be loaded.')
    })

    if (session?.token) {
      apiClient.getPredictions(matchId, session.token).then((rows) => {
        if (active) {
          setHistory(rows)
          setHistoryError('')
        }
      }).catch((error) => {
        if (!active) return
        if (error?.status === 401) clearSession()
        else setHistoryError(error.message || 'Prediction history could not be loaded.')
      })
    }

    return () => { active = false }
    // Refresh after synchronization/reconnect and innings/cycle changes, never on each ball.
  }, [apiClient, clearSession, matchId, match?.currentCycle, inningsNumber, session?.token, syncVersion, refreshVersion])

  useEffect(() => {
    if (!leaderboardUpdate || leaderboardUpdate.matchId !== matchId || !Array.isArray(leaderboardUpdate.leaderboard)) return
    let active = true
    queueMicrotask(() => { if (active) void refreshHistory() })
    return () => { active = false }
  }, [leaderboardUpdate, matchId, refreshHistory])

  async function handleAuth(event) {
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
      if (result.user.role !== 'fan') {
        setAuthError('Prediction entry is available to fan accounts.')
        return
      }
      const nextSession = { token: result.token, user: result.user }
      try { globalThis.localStorage?.setItem(SESSION_KEY, JSON.stringify(nextSession)) } catch { /* Keep the signed-in session in memory if storage is unavailable. */ }
      setSession(nextSession)
      setAuthError('')
      setSubmitMessage(null)
    } catch (error) {
      setAuthError(error.message || 'Authentication failed. Try again.')
    } finally {
      setAuthBusy(false)
    }
  }

  async function submitPrediction() {
    if (!session?.token || !predictionOpen || !selectedBucket || predictionForTarget || submitBusy) return
    setSubmitBusy(true)
    setSubmitMessage(null)
    try {
      await apiClient.submitPrediction(match.id, { innings: inningsNumber, over: targetOver, bucket: selectedBucket }, session.token)
      setSubmittedSelection({ key: targetKey, bucket: selectedBucket })
      setSubmitMessage({ kind: 'success', text: `Prediction saved for ${displayInnings(inningsNumber)}, over ${targetOver}. It cannot be changed.` })
      setRefreshVersion((value) => value + 1)
    } catch (error) {
      if (error?.status === 401) {
        clearSession()
      } else if (error?.status === 409) {
        setExpiredTargetKey(targetKey)
        setSubmitMessage({ kind: 'error', text: 'That prediction window has closed. The live match has moved on.' })
        void refreshHistory()
      } else {
        setSubmitMessage({ kind: 'error', text: error.message || 'Prediction could not be submitted. Please retry.' })
      }
    } finally {
      setSubmitBusy(false)
    }
  }

  return (
    <section className="prediction-panel panel" aria-labelledby="prediction-panel-heading">
      <div className="section-heading prediction-heading">
        <div><p className="eyebrow">MAKE YOUR CALL</p><h2 id="prediction-panel-heading">Next-over prediction</h2></div>
        {session?.user && <span className="prediction-signed-in">Signed in as {session.user.name}</span>}
      </div>

      <div className="prediction-panel-grid">
        <section className="prediction-card" aria-labelledby="prediction-entry-heading">
          <div className="prediction-card-heading">
            <h3 id="prediction-entry-heading">Predict the runs</h3>
            {predictionOpen && <span className="prediction-target">{displayInnings(inningsNumber)} · Over {targetOver}</span>}
          </div>
          {currentOverStarted && predictionOpen && <p className="prediction-lock-note"><LockKeyhole size={14} aria-hidden="true" /> Over {currentOver} has started. Your pick is for over {targetOver}.</p>}
          {!predictionOpen && <p className="prediction-lock-note"><LockKeyhole size={14} aria-hidden="true" /> {expiredTargetKey === targetKey ? 'This prediction window has closed.' : 'Predictions are closed for this innings.'}</p>}
          <div className="prediction-buckets" role="group" aria-label="Predicted runs bucket">
            {BUCKETS.map((bucket) => (
              <button key={bucket} type="button" className="prediction-bucket" aria-pressed={selectedBucket === bucket}
                disabled={!session || session.user.role !== 'fan' || !predictionOpen || Boolean(predictionForTarget) || submittedSelection?.key === targetKey || submitBusy}
                onClick={() => { setSelected({ key: targetKey, bucket }); setSubmitMessage(null) }}>
                {bucket}
              </button>
            ))}
          </div>
          {predictionForTarget && <p className="prediction-submit-status success" role="status"><Check size={15} aria-hidden="true" /> Your pick: {predictionForTarget.bucket}. {predictionForTarget.status === 'settled' ? `Settled for ${predictionForTarget.points} points.` : 'Submitted and locked.'}</p>}
          {!predictionForTarget && submittedSelection?.key === targetKey && <p className="prediction-submit-status success" role="status"><Check size={15} aria-hidden="true" /> Your pick: {submittedSelection.bucket}. Submitted and locked.</p>}
          {submitMessage && <p className={`prediction-submit-status ${submitMessage.kind}`} role="status">{submitMessage.text}</p>}
          {session && !predictionForTarget && <button className="prediction-submit-button" type="button" disabled={!predictionOpen || !selectedBucket || submittedSelection?.key === targetKey || submitBusy} onClick={submitPrediction}>
            {submitBusy ? 'Saving prediction…' : 'Submit prediction'}
          </button>}
          {!session && <p className="prediction-auth-prompt">Sign in with a fan account to submit a pick.</p>}
          {session?.user?.role !== 'fan' && session && <p className="prediction-auth-prompt">Only fan accounts can submit predictions.</p>}

          {!session && <details className="prediction-auth">
            <summary>Sign in or create a fan account</summary>
            <div className="auth-mode-switch" role="group" aria-label="Authentication method">
              <button type="button" aria-pressed={authMode === 'login'} onClick={() => { setAuthMode('login'); setAuthError('') }}>Sign in</button>
              <button type="button" aria-pressed={authMode === 'signup'} onClick={() => { setAuthMode('signup'); setAuthError('') }}>Create account</button>
            </div>
            <form className="prediction-auth-form" onSubmit={handleAuth}>
              {authMode === 'signup' && <label>Name<input name="name" autoComplete="name" maxLength="80" required /></label>}
              <label>Email<input name="email" type="email" autoComplete="email" maxLength="254" required /></label>
              <label>Password<input name="password" type="password" autoComplete={authMode === 'signup' ? 'new-password' : 'current-password'} minLength={authMode === 'signup' ? 8 : 1} maxLength="128" required /></label>
              <button className="prediction-submit-button" type="submit" disabled={authBusy}>{authBusy ? 'Please wait…' : authMode === 'signup' ? 'Create account' : 'Sign in'}</button>
            </form>
          </details>}
          {!session && authError && <p className="prediction-submit-status error" role="alert">{authError}</p>}
          {session && <button className="prediction-logout" type="button" onClick={() => { try { globalThis.localStorage?.removeItem(SESSION_KEY) } catch {} setSession(null); setSelected(null); setSubmittedSelection(null); setSubmitMessage(null) }}>Sign out</button>}
        </section>

        <section className="prediction-card leaderboard-card" aria-labelledby="prediction-leaderboard-heading">
          <div className="prediction-card-heading"><h3 id="prediction-leaderboard-heading"><Trophy size={16} aria-hidden="true" /> Leaderboard</h3><span className="prediction-scope">This match</span></div>
          {leaderboard === null && !leaderboardError && <p className="prediction-muted" role="status">Loading rankings…</p>}
          {leaderboardError && <p className="prediction-inline-error" role="status">{leaderboardError} <button type="button" onClick={() => setRefreshVersion((value) => value + 1)}>Retry</button></p>}
          {!leaderboardError && leaderboard?.length === 0 && <p className="prediction-muted">No predictions yet. Be the first fan on the board.</p>}
          {leaderboard?.length > 0 && <ol className="prediction-leaderboard" aria-label="Match prediction leaderboard">
            {leaderboard.map((entry) => <li key={entry.user.id} className={entry.user.id === session?.user?.id ? 'prediction-leaderboard-self' : ''}>
              <span className="leaderboard-rank">{entry.rank}</span><span className="leaderboard-fan">{entry.user.name}{entry.user.id === session?.user?.id && <small>You</small>}</span>
              <strong>{entry.points} <small>pts</small></strong>
            </li>)}
          </ol>}
        </section>
      </div>

      {session && <section className="prediction-history" aria-labelledby="prediction-history-heading">
        <div className="prediction-card-heading"><h3 id="prediction-history-heading">Your prediction history</h3>{history?.length > 0 && <span className="prediction-scope">{history.length} {history.length === 1 ? 'pick' : 'picks'}</span>}</div>
        {history === null && !historyError && <p className="prediction-muted" role="status">Loading prediction history…</p>}
        {historyError && <p className="prediction-inline-error" role="status">{historyError} <button type="button" onClick={() => void refreshHistory()}>Retry</button></p>}
        {!historyError && history?.length === 0 && <p className="prediction-muted">No predictions yet. Your picks and results will appear here.</p>}
        {history?.length > 0 && <div className="prediction-history-list">
          {history.map((prediction) => <article className="prediction-history-row" key={prediction.id}>
            <div><strong>{displayInnings(prediction.innings)} · Over {prediction.over}</strong><small>Cycle {prediction.cycle} · Picked {prediction.bucket}</small></div>
            <div><strong>{prediction.actual ? `${prediction.actual.runs} runs · ${prediction.actual.bucket}` : prediction.status === 'settled' ? 'Over not played' : 'Actual result pending'}</strong><small>{prediction.status === 'settled' ? 'Settled' : 'Pending settlement'}</small></div>
            <strong className="prediction-points">{prediction.points} <small>pts</small></strong>
          </article>)}
        </div>}
      </section>}
    </section>
  )
}
