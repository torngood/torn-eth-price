import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { Contract, JsonRpcProvider } from 'ethers'

const root = path.resolve(new URL('..', import.meta.url).pathname)
const upstream = process.env.FORK_RPC_URL || 'https://ethereum-rpc.publicnode.com'
const remote = new JsonRpcProvider(upstream)
let anvil, server, local, browser
let anvilErrors = ''
const output = path.join(root, 'test-output')
fs.mkdirSync(output, { recursive: true })

async function port() {
  const socket = net.createServer()
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
  const value = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  return value
}
async function waitReady(url, jsonRpc = false) {
  for (let count = 0; count < 80; count++) {
    try {
      const response = await fetch(url, jsonRpc ? { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'web3_clientVersion', params: [] }), signal: AbortSignal.timeout(1000) } : { signal: AbortSignal.timeout(1000) })
      if (response.ok && (!jsonRpc || /anvil/i.test((await response.json()).result))) return
    } catch {}
    await sleep(500)
  }
  throw new Error('Local test service did not start: ' + anvilErrors.slice(-700))
}

try {
  const block = await remote.getBlockNumber()
  const forkPort = await port(), webPort = await port()
  const forkUrl = `http://127.0.0.1:${forkPort}`, webUrl = `http://127.0.0.1:${webPort}`
  anvil = spawn(process.env.ANVIL_BIN || 'anvil', ['--fork-url', upstream, '--fork-block-number', String(block), '--chain-id', '1',
    '--host', '127.0.0.1', '--port', String(forkPort), '--silent'], { stdio: ['ignore', 'ignore', 'pipe'] })
  anvil.stderr.on('data', data => { anvilErrors = (anvilErrors + String(data)).slice(-4000) })
  await waitReady(forkUrl, true)
  local = new JsonRpcProvider(forkUrl, undefined, { cacheTimeout: -1 })
  assert.match(await local.send('web3_clientVersion', []), /anvil/i)
  await local.send('evm_increaseTime', [3601]); await local.send('evm_mine', [])
  const accounts = await local.send('eth_accounts', [])
  const initialNonce = await local.getTransactionCount(accounts[0], 'latest')
  server = spawn(process.execPath, ['scripts/serve.mjs'], { cwd: root, env: { ...process.env, PORT: String(webPort) }, stdio: 'ignore' })
  await waitReady(webUrl)
  browser = await chromium.launch({ headless: true, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' }) })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, deviceScaleFactor: 1 })
  let forwardedTransactions = 0
  let unavailableCacheBlock = null, primaryReceiptFailures = 0, backupReceiptReads = 0
  const routeRPC = async route => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, body: '' }); return }
    const body = route.request().postData()
    const requests = JSON.parse(body)
    const batch = Array.isArray(requests) ? requests : [requests]
    if (unavailableCacheBlock !== null) {
      if (batch.some(request => request.method === 'eth_getTransactionReceipt')) {
        if (route.request().url().includes('publicnode.com')) {
          primaryReceiptFailures++
          await sleep(300)
          const errors = batch.map(request => ({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Receipt RPC temporarily unavailable' } }))
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Array.isArray(requests) ? errors : errors[0]) })
          return
        }
        backupReceiptReads++
      }
      if (batch.some(request => request.method === 'eth_call' && Number(request.params[1]) === unavailableCacheBlock)) {
        const errors = batch.map(request => ({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Archive requests require a personal token' } }))
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(Array.isArray(requests) ? errors : errors[0]) })
        return
      }
    }
    for (const request of Array.isArray(requests) ? requests : [requests]) {
      if (request.method === 'eth_sendTransaction' || request.method === 'eth_sendRawTransaction') forwardedTransactions++
    }
    // ALL browser RPC traffic is redirected to the verified local Anvil, never the mainnet upstream.
    const response = await fetch(forkUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
    await route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: await response.text() })
  }
  await context.route('https://ethereum-rpc.publicnode.com/**', routeRPC)
  await context.route('https://rpc.mevblocker.io/**', routeRPC)
  await context.addInitScript(({ accounts }) => {
    const listeners = {}
    window.__walletTest = { account: accounts[0], chainId: '0x1', calls: [], rejectConnect: false, rejectTransaction: false,
      emit(event, value) { for (const fn of listeners[event] || []) fn(value) } }
    const provider = {
      on(event, handler) { (listeners[event] ||= []).push(handler) },
      removeListener(event, handler) { listeners[event] = (listeners[event] || []).filter(fn => fn !== handler) },
      async request({ method, params = [] }) {
        const state = window.__walletTest
        state.calls.push(method)
        if (method === 'eth_chainId') return state.chainId
        if (method === 'eth_accounts') return [state.account]
        if (method === 'eth_requestAccounts') {
          if (state.rejectConnect) { state.rejectConnect = false; throw Object.assign(new Error('User rejected'), { code: 4001 }) }
          return [state.account]
        }
        if (method === 'wallet_switchEthereumChain') { state.chainId = params[0].chainId; state.emit('chainChanged', state.chainId); return null }
        if (method === 'eth_sendTransaction' && state.rejectTransaction) { state.rejectTransaction = false; throw Object.assign(new Error('User rejected'), { code: 4001 }) }
        const result = await (await fetch('https://ethereum-rpc.publicnode.com/', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 777, method, params })
        })).json()
        if (result.error) throw Object.assign(new Error(result.error.message), { code: result.error.code })
        return result.result
      }
    }
    const detail = { info: { uuid: 'local-fork-wallet-test', name: '本地分叉测试钱包', rdns: 'test.anvil' }, provider }
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail })))
  }, { accounts })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => { errors.push(error.message); console.error('Browser error:', error.message) })
  page.locator('#notice:not([hidden])').waitFor({ timeout: 120000 })
    .then(async () => console.error('Page notice:', await page.locator('#notice').innerText())).catch(() => {})
  await page.goto(webUrl)
  await page.locator('#verifiedLabel.verified').waitFor({ timeout: 120000 }).catch(async error => {
    console.error('Initial page state:', await page.locator('body').innerText())
    console.error('Browser errors:', errors)
    throw error
  })
  const totalRows = await page.locator('#poolRows tr').count()
  assert.equal(totalRows, 3)
  assert.equal(await page.locator('[data-scope=eth]').getAttribute('aria-pressed'), 'true')
  assert((await page.locator('.pool-name').allTextContents()).every(name => / ETH$/.test(name)))
  assert.equal(await page.locator('#poolRows').getByText('免协议费', { exact: true }).count(), 0)
  const dueCount = await page.locator('#poolRows .status-label').filter({ hasText: '待刷新' }).count()
  assert(dueCount > 0)
  assert.equal(forwardedTransactions, 0)
  assert.deepEqual(await page.locator('[data-scope]').evaluateAll(items => items.map(item => item.dataset.scope)), ['eth', 'all'])
  const selectedBeforeLanguageChange = await page.locator('[data-pool]:checked').evaluateAll(items => items.map(item => item.dataset.pool))
  assert.equal(selectedBeforeLanguageChange.length, dueCount)
  await page.locator('#languageButton').click()
  assert.equal(await page.locator('html').getAttribute('lang'), 'en')
  assert.deepEqual(await page.locator('[data-scope]').allTextContents(), ['ETH pools', 'All assets'])
  assert.deepEqual(await page.locator('[data-pool]:checked').evaluateAll(items => items.map(item => item.dataset.pool)), selectedBeforeLanguageChange)
  assert.equal(await page.evaluate(() => window.__walletTest.calls.length), 0)
  const englishBody = (await page.locator('body').innerText()).replace('中文', '')
  assert(!/[\u4e00-\u9fff]/.test(englishBody), 'English overview must not retain Chinese UI text')
  await page.screenshot({ path: path.join(output, 'desktop-en.png') })
  await page.reload()
  await page.locator('#verifiedLabel.verified').waitFor({ timeout: 120000 })
  assert.equal(await page.locator('html').getAttribute('lang'), 'en')
  await page.locator('#languageButton').click()
  assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN')
  await page.screenshot({ path: path.join(output, 'desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'Mobile page must not overflow horizontally')
  await page.screenshot({ path: path.join(output, 'mobile.png'), fullPage: true })
  await page.locator('#languageButton').click()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'English mobile header must not overflow')
  await page.screenshot({ path: path.join(output, 'mobile-en.png') })
  await page.locator('#languageButton').click()
  await page.setViewportSize({ width: 1440, height: 1050 })
  await page.locator('[data-scope=eth]').click()
  assert.equal(await page.locator('#poolRows tr').count(), 3)
  await page.locator('#onlyDue').check()
  assert.equal(await page.locator('#poolRows tr').count(), 3)
  await page.locator('#onlyDue').uncheck()
  await page.locator('[data-scope=all]').click()
  const allAssetRows = await page.locator('#poolRows tr').count()
  assert.equal(allAssetRows, 8)
  assert.deepEqual(await page.locator('[data-pool]:checked').evaluateAll(items => items.map(item => item.dataset.pool)), selectedBeforeLanguageChange)
  assert.equal(await page.locator('#poolRows').getByText('免协议费', { exact: true }).count(), 0)
  const otherCheckbox = page.locator('#poolRows tr').filter({ has: page.locator('.asset-icon.dai') }).first().locator('[data-pool]')
  const otherAddress = await otherCheckbox.getAttribute('data-pool')
  assert.equal(await otherCheckbox.isChecked(), false)
  await otherCheckbox.check()
  assert.equal(await page.locator('[data-pool]:checked').count(), dueCount + 1)
  await page.locator('#refreshButton').click()
  await page.waitForFunction(() => !document.getElementById('refreshButton').disabled)
  assert.equal(await otherCheckbox.isChecked(), true, 'Manual asset selection must survive data refresh')
  await page.locator('#selectDueButton').click()
  assert.equal(await otherCheckbox.isChecked(), false)
  assert.deepEqual(await page.locator('[data-pool]:checked').evaluateAll(items => items.map(item => item.dataset.pool)), selectedBeforeLanguageChange)
  const fees = new Contract('0x5f6c97c6ad7bdd0ae7e0dd4ca33a4ed3fdabd4d7', ['function instanceFeeUpdated(address) view returns (uint256)'], local)
  const otherUpdatedAt = await fees.instanceFeeUpdated(otherAddress)

  await page.evaluate(() => { window.__walletTest.rejectConnect = true })
  await page.locator('#walletButton').click()
  await page.getByRole('button', { name: /本地分叉测试钱包/ }).click()
  await page.locator('#walletMessage').filter({ hasText: '取消' }).waitFor()
  assert.equal(forwardedTransactions, 0)
  await page.getByRole('button', { name: /本地分叉测试钱包/ }).click()
  await page.locator('#walletDialog').waitFor({ state: 'hidden' })

  await page.evaluate(() => { window.__walletTest.chainId = '0x38'; window.__walletTest.emit('chainChanged', '0x38') })
  await page.locator('#previewButton').click()
  await page.locator('#previewDialog[open]').waitFor({ timeout: 120000 })
  assert(await page.evaluate(() => window.__walletTest.calls.includes('wallet_switchEthereumChain')))
  assert.match(await page.locator('#previewContent').innerText(), /0 ETH/)
  const originalCalldata = await page.locator('#previewContent code').textContent()
  await page.evaluate(() => document.getElementById('languageButton').click())
  assert.match(await page.locator('#previewContent').innerText(), /ETH transfer value/)
  assert(!/[\u4e00-\u9fff]/.test(await page.locator('#previewContent').innerText()))
  assert.equal(await page.locator('#previewContent code').textContent(), originalCalldata)
  assert.equal(forwardedTransactions, 0)
  await page.screenshot({ path: path.join(output, 'preview-en.png') })
  await page.evaluate(() => document.getElementById('languageButton').click())
  await page.screenshot({ path: path.join(output, 'preview.png'), fullPage: true })
  await page.evaluate(account => { window.__walletTest.account = account; window.__walletTest.emit('accountsChanged', [account]) }, accounts[1])
  await page.locator('#previewDialog').waitFor({ state: 'hidden' })
  assert.equal(forwardedTransactions, 0)
  await page.evaluate(account => { window.__walletTest.account = account; window.__walletTest.emit('accountsChanged', [account]) }, accounts[0])

  await page.locator('#previewButton').click()
  await page.locator('#previewDialog[open]').waitFor({ timeout: 120000 })
  await page.evaluate(() => { window.__walletTest.rejectTransaction = true })
  await page.locator('#sendButton').click()
  await page.locator('#previewMessage').filter({ hasText: '取消' }).waitFor()
  await page.evaluate(() => document.getElementById('languageButton').click())
  assert.match(await page.locator('#previewMessage').textContent(), /cancelled/)
  await page.evaluate(() => document.getElementById('languageButton').click())
  assert.equal(forwardedTransactions, 0)
  await page.locator('#cancelPreview').click()

  await page.locator('#previewButton').click()
  await page.locator('#previewDialog[open]').waitFor({ timeout: 120000 })
  await page.evaluate(() => document.getElementById('languageButton').click())
  await page.locator('#sendButton').click()
  await page.locator('#transactionsSection').waitFor({ state: 'visible', timeout: 120000 })
  await local.send('evm_mine', [])
  await page.locator('#checkTransactions').click()
  await page.getByText('Confirmed and fee caches verified', { exact: true }).waitFor({ timeout: 120000 })
  assert.equal(forwardedTransactions, 1)
  assert.equal(await local.getTransactionCount(accounts[0], 'latest'), initialNonce + 1)
  const record = await page.evaluate(() => JSON.parse(localStorage.getItem('tornado.fee-wallet.transactions.v1'))[0])
  assert.equal(record.status, 'confirmed')
  assert.equal(record.updatedFees.length, dueCount)
  assert.deepEqual([...record.addresses].sort(), [...selectedBeforeLanguageChange].sort(), 'Default transaction must update only selected ETH pools')
  assert.equal(await fees.instanceFeeUpdated(otherAddress), otherUpdatedAt, 'Default ETH update must leave other asset caches untouched')
  const tx = await local.getTransaction(record.hash)
  assert.equal(tx.value, 0n)
  assert.equal(tx.to.toLowerCase(), '0x5f6c97c6ad7bdd0ae7e0dd4ca33a4ed3fdabd4d7')
  await page.screenshot({ path: path.join(output, 'confirmed.png'), fullPage: true })
  await page.reload()
  await page.locator('#verifiedLabel.verified').waitFor({ timeout: 120000 })
  await page.getByText('Confirmed and fee caches verified', { exact: true }).waitFor()
  assert.equal(forwardedTransactions, 1)

  // Reproduce a stored 1/2 record: receipt RPC fails, backup proves execution,
  // and historical eth_call is unavailable. It must unlock without resubmission.
  unavailableCacheBlock = record.blockNumber
  await page.evaluate(record => {
    localStorage.setItem('tornado.fee-wallet.transactions.v1', JSON.stringify([{ ...record, status: 'confirming', confirmations: 1, cacheVerified: undefined, updatedFees: undefined }]))
  }, record)
  await page.reload()
  await page.locator('#verifiedLabel.verified').waitFor({ timeout: 120000 })
  await Promise.all([page.locator('#refreshButton').click(), page.locator('#checkTransactions').click()])
  await page.getByText('Transaction confirmed; cache check pending', { exact: true }).waitFor({ timeout: 120000 })
  await page.waitForFunction(() => !document.getElementById('refreshButton').disabled)
  await page.locator('[data-pool]').first().check()
  assert.equal(await page.locator('#previewButton').isEnabled(), true)
  assert(!/Waiting for the previous/.test(await page.locator('#previewButton').innerText()))
  assert(!/1\/2/.test(await page.locator('#transactionRows').innerText()))
  assert(primaryReceiptFailures > 0)
  assert(backupReceiptReads > 0)
  const recovered = await page.evaluate(() => JSON.parse(localStorage.getItem('tornado.fee-wallet.transactions.v1'))[0])
  assert.equal(recovered.status, 'chain-confirmed')
  assert.equal(recovered.cacheVerified, false)
  assert.equal(forwardedTransactions, 1, 'Recovery must never submit another transaction')
  await page.screenshot({ path: path.join(output, 'confirmed-cache-unavailable.png'), fullPage: true })
  assert.deepEqual(errors, [])
  const report = {
    status: 'passed', environment: 'Headless Chrome, isolated profile, mock EIP-1193 wallet + local Anvil mainnet fork',
    forkBlock: block, defaultEthInstances: totalRows, allFeeBearingInstances: allAssetRows, updatedInstances: record.updatedFees.length,
    browserWalletTransactions: forwardedTransactions, mainnetTransactions: 0,
    checks: ['Chinese and English UI', 'language persistence', 'ETH tab before All assets', 'default ETH-only view and transaction',
      'free pools hidden in both views', 'other assets require manual selection', 'manual selection survives refresh', 'other asset caches unchanged by default update', 'language switch preserves selection and calldata',
      'desktop render', 'mobile no page overflow in both languages', 'asset and due filters', 'wallet connection cancellation',
      'network switch', 'account-change invalidates preview', 'transaction cancellation without broadcast',
      'zero ETH value + fixed updateFees target', 'two confirmations and event/storage verification', 'record recovery on reload',
      'receipt RPC failover', 'archive failure unlocks after verified inclusion', 'refresh does not interrupt receipt checks', 'recovery does not submit a duplicate transaction'],
    consoleErrors: errors, screenshots: ['desktop.png', 'mobile.png', 'preview.png', 'confirmed.png']
  }
  fs.writeFileSync(path.join(output, 'browser-report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
} finally {
  await browser?.close()
  local?.destroy(); remote.destroy()
  for (const child of [server, anvil]) {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM')
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(2000)])
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  }
}
