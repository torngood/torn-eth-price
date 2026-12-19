import assert from 'node:assert/strict'
import test from 'node:test'
globalThis.ethers = await import('ethers')
const { walletAccount, assertWalletMainnet, submitUpdate, humanWalletError } = await import('../src/wallet-actions.mjs')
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
