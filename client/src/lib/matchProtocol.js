function validDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

export function validCommentaryUpdate(frame, matchId) {
  const item = frame?.commentary
  return Boolean(frame?.type === 'commentary_update' && frame.matchId === matchId && Number.isSafeInteger(frame.seq) && frame.seq > 0 &&
    Number.isSafeInteger(frame.cycle) && frame.cycle > 0 && Number.isSafeInteger(frame.innings) && frame.innings > 0 &&
    Number.isSafeInteger(frame.over) && frame.over > 0 && Number.isSafeInteger(frame.ball) && frame.ball > 0 &&
    typeof item?.text === 'string' && item.text.trim().length > 0 && item.text.length <= 180 &&
    ['ai', 'fallback'].includes(item.source) &&
    (item.source === 'ai' ? item.fallbackReason === null : typeof item.fallbackReason === 'string') && validDate(item.generatedAt))
}

export function validInningsSummary(frame, matchId) {
  return Boolean(frame?.type === 'innings_summary' && frame.matchId === matchId && Number.isSafeInteger(frame.cycle) && frame.cycle > 0 &&
    Number.isSafeInteger(frame.innings) && [1, 2].includes(frame.innings) && Array.isArray(frame.highlights) && frame.highlights.length === 3 &&
    frame.highlights.every((highlight) => typeof highlight === 'string' && highlight.trim().length > 0 && highlight.length <= 240) &&
    ['ai', 'fallback'].includes(frame.source) && (frame.source === 'ai' ? frame.fallbackReason === null : typeof frame.fallbackReason === 'string') && validDate(frame.generatedAt))
}

export function validChatMessage(frame, matchId) {
  const message = frame?.message
  return Boolean(frame?.type === 'chat_message' && frame.matchId === matchId && message?.moderationStatus === 'approved' &&
    (message.publicationId === undefined || (Number.isSafeInteger(message.publicationId) && message.publicationId > 0)) &&
    message.matchId === matchId && Number.isSafeInteger(message.id) && message.id > 0 && typeof message.text === 'string' &&
    message.text.length > 0 && message.text.length <= 500 && Number.isSafeInteger(message.user?.id) &&
    typeof message.user?.name === 'string' && validDate(message.createdAt))
}

export function validLeaderboardUpdate(frame, matchId) {
  return Boolean(frame?.type === 'leaderboard_update' && frame.matchId === matchId && Number.isSafeInteger(frame.lastSeq) &&
    frame.lastSeq >= 0 && Array.isArray(frame.leaderboard))
}

export function validSyncError(frame, matchId, type) {
  return Boolean(frame?.type === type && frame.matchId === matchId && typeof frame.message === 'string')
}
