export function decideRefresh({ cachedFee, freshFee, updatedAt, timestamp, enabled = true }, policy) {
  const cached = BigInt(cachedFee)
  const fresh = BigInt(freshFee)
  if (!enabled) return { due: false, reason: 'disabled' }
  if (cached < 0n || fresh < 0n) throw new Error('Negative fee')
  const age = timestamp - updatedAt
  if (!Number.isSafeInteger(age) || age < 0) throw new Error('Invalid cache timestamp')
  if (cached === 0n && fresh === 0n) return { due: false, reason: 'zero-fee', age }
  if (age < policy.minAgeSeconds) return { due: false, reason: 'minimum-interval', age }
  if (cached === 0n) return { due: true, reason: 'uninitialized-fee', age }
  if (age >= policy.maxAgeSeconds) return { due: true, reason: 'maximum-age', age }
  const delta = fresh >= cached ? fresh - cached : cached - fresh
  if (delta > 0n && delta * 10000n >= cached * BigInt(policy.deviationBps)) {
    return { due: true, reason: 'absolute-deviation', age }
  }
  return { due: false, reason: 'within-policy', age }
}

export function deviationPercent(cachedFee, freshFee) {
  const cached = BigInt(cachedFee)
  const fresh = BigInt(freshFee)
  if (cached === 0n) return fresh === 0n ? '0.00%' : 'initial'
  const diff = fresh - cached
  const absolute = (diff < 0n ? -diff : diff) * 10000n / cached
  return `${diff < 0n ? '-' : '+'}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}%`
}

export function chunks(items, size) {
  if (!Number.isInteger(size) || size < 1) throw new Error('Invalid batch size')
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))
}
