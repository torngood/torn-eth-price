import assert from 'node:assert/strict'
import test from 'node:test'
globalThis.ethers = await import('ethers')
const { walletAccount, assertWalletMainnet, submitUpdate, humanWalletError, inspectUpdate, isPending, isTracked } = await import('../src/wallet-actions.mjs')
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
