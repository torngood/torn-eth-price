export function hasProtocolFee(row) {
  return Number.isFinite(row.protocolFeeBps) && row.protocolFeeBps > 0
}

export function canSelectPool(row) {
  return hasProtocolFee(row) && !row.error && !(row.cachedFeeWei === '0' && row.freshFeeWei === '0')
}

export function visiblePools(rows, scope = 'eth', onlyDue = false) {
  return rows.filter(row => hasProtocolFee(row) && !(row.cachedFeeWei === '0' && row.freshFeeWei === '0') &&
    (scope === 'all' || !row.isERC20) && (!onlyDue || row.due))
}

export function defaultEthSelection(rows) {
  return new Set(rows.filter(row => !row.isERC20 && row.due && canSelectPool(row)).map(row => row.address))
}
