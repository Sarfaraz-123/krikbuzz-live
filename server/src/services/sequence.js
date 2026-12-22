const MAX_SEQUENCE = 2_147_483_647

export function parseSequence(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) {
    throw new TypeError('Sequence must be a non-negative integer')
  }

  const sequence = Number(value)
  if (!Number.isSafeInteger(sequence) || sequence > MAX_SEQUENCE) {
    throw new TypeError('Sequence must be a non-negative integer')
  }
  return sequence
}
