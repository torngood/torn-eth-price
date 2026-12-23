import assert from 'node:assert/strict'
import test from 'node:test'
globalThis.ethers = await import('ethers')
const { walletAccount, assertWalletMainnet, submitUpdate, humanWalletError, inspectUpdate, inspectUpdateWithFallback, isPending, isTracked } = await import('../src/wallet-actions.mjs')
const { TARGET } = await import('../src/shared/protocol.mjs')
const { FEE_ABI } = await import('../src/shared/reader.mjs')
const account = '0x0000000000000000000000000000000000000001'

test('connecting requests accounts only on explicit access, without signing', async () => {
  const methods = []
  const provider = { request: async ({ method }) => { methods.push(method); return [account] } }
  assert.equal(await walletAccount(provider, true), account)
  assert.deepEqual(methods, ['eth_requestAccounts'])
})

test('wrong chain and changed account are rejected before any transaction request', async () => {
  let sends = 0
  const provider = { request: async ({ method }) => {
    if (method === 'eth_chainId') return '0x38'
    if (method === 'eth_sendTransaction') sends++
    return [account]
  } }
  await assert.rejects(assertWalletMainnet(provider), /主网/)
  provider.request = async ({ method }) => method === 'eth_chainId' ? '0x1' : [account]
  await assert.rejects(assertWalletMainnet(provider, '0x0000000000000000000000000000000000000002'), /账户已变化/)
  assert.equal(sends, 0)
})

test('stale preview is rejected before RPC reads and wallet signing', async () => {
  const provider = { request: async ({ method }) => method === 'eth_chainId' ? '0x1' : [account] }
  await assert.rejects(submitUpdate({}, provider, { account, preparedAt: Date.now() - 121000 }), /超过 2 分钟/)
})

test('wallet cancellation, outstanding requests and gas errors have distinct messages', () => {
  assert.match(humanWalletError({ code: 4001 }), /取消/)
  assert.match(humanWalletError({ code: -32002 }), /待处理请求/)
  assert.match(humanWalletError({ code: 'INSUFFICIENT_FUNDS' }), /ETH 余额/)
})


const hash = '0x' + 'a'.repeat(64)
const record = { hash, account, status: 'submitted' }
function rpc({ tx = null, count = 0, receipts = [null] } = {}) {
  return {
    getTransactionReceipt: async () => receipts.length > 1 ? receipts.shift() : receipts[0],
    getTransaction: async () => tx,
    getBlockNumber: async () => 100,
    getTransactionCount: async (address, block) => {
      assert.equal(address, account)
      assert.equal(block, 99)
      return count
    }
  }
}
test('unknown old hash never guesses nonce or marks cancellation', async () => {
  assert.deepEqual(await inspectUpdate(rpc({count: 999}), record), { status: 'submitted', confirmations: 0 })
})
test('pending transaction remembers observed nonce and keeps lock', async () => {
  const result = await inspectUpdate(rpc({tx:{from:account,nonce:7},count:7}), record)
  assert.equal(result.nonce, 7)
  assert.equal(isPending(result), true)
})
test('mined replacement consumes original nonce and unlocks', async () => {
  const result = await inspectUpdate(rpc({count:8}), {...record, nonce:7})
  assert.equal(result.status, 'replaced')
  assert.equal(isPending(result), false)
})
test('original receipt appearing during replacement check is not discarded', async () => {
  const result = await inspectUpdate(rpc({count:8,receipts:[null,{}]}), {...record, nonce:7})
  assert.equal(result.status, 'confirming')
})
test('manual release is preserved even when original hash remains unknown, but still tracked', async () => {
  const result = await inspectUpdate(rpc(), {...record,status:'tracking-paused'})
  assert.equal(result.status, 'tracking-paused')
  assert.equal(isPending(result), false)
  assert.equal(isTracked(result), true)
})
test('RPC failure does not infer replacement', async () => {
  const provider = rpc({count:8})
  provider.getTransactionCount = async () => { throw new Error('RPC error') }
  await assert.rejects(inspectUpdate(provider, {...record,nonce:7}), /RPC error/)
})

const iface = new globalThis.ethers.Interface(FEE_ABI)
const pool = '0x0000000000000000000000000000000000000002'
const data = iface.encodeFunctionData('updateFees', [[pool]])
const includedRecord = { ...record, status: 'confirming', confirmations: 1, data, addresses: [pool] }
function includedRpc({ archiveError = false, fee = 500n, logs } = {}) {
  return {
    getNetwork: async () => ({ chainId: 1n }),
    getTransactionReceipt: async () => ({ status: 1, blockNumber: 99, blockHash: hash,
      gasUsed: 200000n, gasPrice: 1000000000n,
      logs: logs || [{ address: TARGET.proxy, ...iface.encodeEventLog(iface.getEvent('FeeUpdated'), [pool, 500n]) }] }),
    getBlockNumber: async () => 100,
    getBlock: async () => ({ hash, timestamp: 1000 }),
    getTransaction: async () => ({ to: TARGET.proxy, from: account, data, value: 0n, chainId: 1n }),
    call: async request => {
      assert.equal(request.blockTag, 99)
      if (archiveError) throw Object.assign(new Error('Archive requests require a personal token'), { code: 'CALL_EXCEPTION' })
      const fn = iface.parseTransaction(request).name
      return iface.encodeFunctionResult(fn, [fn === 'instanceFee' ? fee : 1000n])
    }
  }
}

test('a successful included transaction unlocks updates when historical cache reads fail', async () => {
  const result = await inspectUpdate(includedRpc({ archiveError: true }), includedRecord)
  assert.equal(result.status, 'chain-confirmed')
  assert.equal(result.confirmations, 2)
  assert.equal(result.cacheVerified, false)
  assert.equal(result.eventFees.length, 1)
  assert.equal(result.updatedFees, undefined)
  assert.equal(isPending(result), false)
  assert.equal(isTracked(result), false, 'Archive errors must not trigger endless automatic polling')
})

test('successful historical cache reads retain full cache verification', async () => {
  const result = await inspectUpdate(includedRpc(), includedRecord)
  assert.equal(result.status, 'confirmed')
  assert.equal(result.cacheVerified, true)
  assert.equal(result.updatedFees.length, 1)
})

test('cache mismatch and incorrect event coverage are not reported as verified success', async () => {
  assert.equal((await inspectUpdate(includedRpc({ fee: 501n }), includedRecord)).status, 'verification-failed')
  const provider = includedRpc({ logs: [{ address: TARGET.proxy, ...iface.encodeEventLog(iface.getEvent('FeeUpdated'), [account, 500n]) }] })
  provider.call = async () => { assert.fail('Invalid event must be rejected before archive reads') }
  assert.equal((await inspectUpdate(provider, includedRecord)).status, 'verification-failed')
})

test('failed receipt RPC switches to the backup without depending on the snapshot provider', async () => {
  const failed = { getNetwork: async () => ({ chainId: 1n }), getTransactionReceipt: async () => { throw new Error('RPC unavailable') } }
  assert.equal((await inspectUpdateWithFallback([failed, includedRpc()], includedRecord)).status, 'confirmed')
})

test('a lagging RPC cannot hide the receipt available from the backup', async () => {
  const lagging = { ...rpc(), getNetwork: async () => ({ chainId: 1n }) }
  assert.equal((await inspectUpdateWithFallback([lagging, includedRpc()], includedRecord)).status, 'confirmed')
})

test('unconfirmed or unreadable transactions never get an automatic unlock', async () => {
  const pending = { ...rpc(), getNetwork: async () => ({ chainId: 1n }) }
  assert.equal(isPending(await inspectUpdateWithFallback([pending], record)), true)
  const failed = { getNetwork: async () => { throw new Error('RPC offline') } }
  await assert.rejects(inspectUpdateWithFallback([failed], record), /RPC offline/)
  const wrongChain = { getNetwork: async () => ({ chainId: 56n }) }
  await assert.rejects(inspectUpdateWithFallback([wrongChain], record), /Wrong chain/)
})
