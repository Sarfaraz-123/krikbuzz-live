import { useEffect, useState } from 'react'
import { Trophy } from 'lucide-react'

const DISPLAY_MS = 10_000

function TimedResult({ summary, announce }) {
  // Use the stored completion time so replay and repeated snapshots cannot
  // restart an old result's display window.
  const expiresAt = Date.parse(summary.completedAt) + DISPLAY_MS
  const [visible, setVisible] = useState(() => expiresAt > Date.now())

  useEffect(() => {
    if (!visible) return undefined
    const timer = setTimeout(() => setVisible(false), Math.min(DISPLAY_MS, Math.max(0, expiresAt - Date.now())))
    return () => clearTimeout(timer)
  }, [expiresAt, visible])

  if (!visible) return null
  return (
    <div className="previous-result" role={announce ? 'status' : undefined}>
      <Trophy size={16} aria-hidden="true" />
      <span>Previous match · Cycle {summary.cycle}</span>
      <strong>{summary.result}</strong>
    </div>
  )
}

export function PreviousResult({ match, announce = false }) {
  const previous = match?.recentCycleSummaries?.find((item) =>
    item.cycle === match.currentCycle - 1 && item.status === 'completed' && item.result && item.completedAt)
  return previous
    ? <TimedResult key={previous.completedAt} summary={previous} announce={announce} />
    : null
}
