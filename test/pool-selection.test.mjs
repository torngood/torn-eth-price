import assert from 'node:assert/strict'
import test from 'node:test'
import { visiblePools, defaultEthSelection, canSelectPool } from '../src/pool-selection.mjs'

const rows = [
  { address: 'eth-free', isERC20: false, protocolFeeBps: 0, cachedFeeWei: '0', freshFeeWei: '0', due: false },
  { address: 'eth-due', isERC20: false, protocolFeeBps: 30, cachedFeeWei: '100', freshFeeWei: '110', due: true },
  { address: 'eth-current', isERC20: false, protocolFeeBps: 30, cachedFeeWei: '100', freshFeeWei: '100', due: false },
  { address: 'dai-due', isERC20: true, protocolFeeBps: 30, cachedFeeWei: '100', freshFeeWei: '110', due: true },
  { address: 'usdc-free', isERC20: true, protocolFeeBps: 0, cachedFeeWei: '50', freshFeeWei: '0', due: true },
  { address: 'rounded-zero', isERC20: true, protocolFeeBps: 30, cachedFeeWei: '0', freshFeeWei: '0', due: false }
]

test('default view contains only ETH pools with protocol fees', () => {
  assert.deepEqual(visiblePools(rows).map(row => row.address), ['eth-due', 'eth-current'])
})

test('all assets excludes free pools, including obsolete nonzero cache and rounded zero fees', () => {
  assert.deepEqual(visiblePools(rows, 'all').map(row => row.address), ['eth-due', 'eth-current', 'dai-due'])
  assert.equal(canSelectPool(rows[4]), false)
})

test('automatic selection stays ETH-only even in the All assets view', () => {
  const all = visiblePools(rows, 'all')
  assert.deepEqual([...defaultEthSelection(all)], ['eth-due'])
  assert.equal(canSelectPool(all.find(row => row.address === 'dai-due')), true)
})

test('unreadable fee-bearing pools remain visible but cannot be selected', () => {
  const failed = { address: 'read-error', isERC20: false, protocolFeeBps: 30, error: 'RPC unavailable', due: false }
  assert.deepEqual(visiblePools([failed]), [failed])
  assert.equal(canSelectPool(failed), false)
  assert.equal(defaultEthSelection([failed]).size, 0)
})
