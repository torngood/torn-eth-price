import { t, getLanguage, setLanguage, applyStaticTranslations, translateMessage } from './i18n.mjs'
import { TARGET } from './shared/protocol.mjs'
import { hasProtocolFee, canSelectPool, visiblePools, defaultEthSelection } from './pool-selection.mjs'
import { connectAndRead, makeProvider } from './shared/reader.mjs'
import { walletAccount, assertWalletMainnet, prepareUpdate, submitUpdate, inspectUpdateWithFallback, isPending, isTracked, humanWalletError } from './wallet-actions.mjs'

const $ = id => document.getElementById(id)
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))
const short = address => address ? address.slice(0, 6) + '…' + address.slice(-4) : '—'
const number = (value, digits = 5) => new Intl.NumberFormat('en-US', { maximumFractionDigits: digits }).format(Number(value))
const config = { rpcUrls: ['https://ethereum-rpc.publicnode.com', 'https://rpc.mevblocker.io'], scope: 'all',
  policy: { minAgeSeconds: 300, maxAgeSeconds: 3600, deviationBps: 100 } }
const storeKey = 'tornado.fee-wallet.transactions.v1'
const state = { snapshot: null, provider: null, fresh: false, loading: false, busy: false,
  selected: new Set(), manual: false, filter: 'eth', onlyDue: false,
  wallets: new Map(), injected: null, account: null, chainId: null, preview: null,
  walletListeners: null, records: [], checking: false, review: null, notice: null, messages: {}, toast: null }
let toastTimer, connectAfterSelect = false, releaseHash = null

function toast(key, parameters = {}) {
  state.toast = { key, parameters }
  $('toast').textContent = t(key, parameters); $('toast').hidden = false
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true }, 4000)
}
function notice(key = '', parameters = {}, success = false) {
  state.notice = { key, parameters, success }
  const translated = Object.fromEntries(Object.entries(parameters).map(([name, value]) => [name, typeof value === 'string' ? translateMessage(value) : value]))
  $('notice').textContent = t(key, translated); $('notice').hidden = !key
  $('notice').classList.toggle('success', success)
}
function setMessage(id, key, parameters = {}) {
  state.messages[id] = { key, parameters }
  $(id).textContent = t(key, parameters)
}
function ageText(seconds) {
  if (!Number.isFinite(seconds)) return '—'
  if (seconds < 60) return t('刚刚')
  if (seconds < 3600) return t('{minutes} 分钟前', { minutes: Math.floor(seconds / 60) })
  if (seconds < 86400) return t('{hours} 小时 {minutes} 分钟前', { hours: Math.floor(seconds / 3600), minutes: Math.floor(seconds % 3600 / 60) })
  return t('{days} 天 {hours} 小时前', { days: Math.floor(seconds / 86400), hours: Math.floor(seconds % 86400 / 3600) })
}
function visibleRows() {
  return visiblePools(state.snapshot?.rows || [], state.filter, state.onlyDue)
}
const eligible = canSelectPool
function chooseDue() {
  state.manual = false
  state.selected = defaultEthSelection(visibleRows())
}
function pendingRecords() { return state.records.filter(isPending) }
function trackedRecords() { return state.records.filter(isTracked) }

function renderMetrics() {
  const snapshot = state.snapshot
  if (!snapshot) return
  const price = snapshot.rows.find(row => row.impliedWethPerTorn)?.impliedWethPerTorn
  $('priceMetric').innerHTML = price ? `${number(price, 7)} <small>WETH</small>` : '—'
  $('priceCaption').textContent = t('1 TORN · {minutes} 分钟 TWAP 费用推算', { minutes: Math.round(snapshot.twapSeconds / 60) })
  const scopedRows = visiblePools(snapshot.rows, state.filter)
  const due = scopedRows.filter(row => row.due).length
  $('dueMetric').innerHTML = `${due}<small> / ${scopedRows.length}</small>`
  const nonzero = scopedRows.filter(eligible)
  const oldest = Math.max(0, ...nonzero.map(row => row.age || 0))
  $('ageMetric').innerHTML = oldest >= 3600 ? `${number(oldest / 3600, 1)} <small>${t('小时')}</small>` : `${Math.floor(oldest / 60)} <small>${t('分钟')}</small>`
  $('blockMetric').textContent = number(snapshot.blockNumber, 0)
  $('readCaption').textContent = state.fresh ? t('主网数据已读取 · 自动刷新开启') : t('上次读取的数据 · 请重新刷新')
  $('verifiedLabel').textContent = state.fresh ? t('合约身份已核对') : t('等待重新核对')
  $('verifiedLabel').classList.toggle('verified', state.fresh)
  $('policyCaption').textContent = t('TWAP {minutes} 分钟 · 最短更新间隔 5 分钟', { minutes: snapshot.twapSeconds / 60 })
}

function renderTable() {
  if (!state.snapshot) return
  const rows = visibleRows()
  $('poolRows').innerHTML = rows.length ? rows.map(row => {
    const zero = row.cachedFeeWei === '0' && row.freshFeeWei === '0'
    const selected = state.selected.has(row.address)
    const symbol = row.symbol || t('未知')
    const status = row.error ? t('读取失败') : zero ? t('免协议费') : row.due ? t('待刷新') : t('正常')
    const negative = row.deviation?.startsWith('-')
    const deviationClass = row.deviation === '0.00%' ? 'zero' : negative ? 'negative' : ''
    const assetClass = /^[a-z0-9]+$/i.test(symbol) ? symbol.toLowerCase() : ''
    const amount = row.denomination ? number(row.denomination, 6) : '—'
    return `<tr class="${selected ? 'row-selected' : ''}"><td class="select-cell"><input type="checkbox" data-pool="${row.address}" aria-label="${esc(t('选择 {amount} {symbol} 池子', { amount, symbol }))}" ${selected ? 'checked' : ''} ${!eligible(row) || state.busy ? 'disabled' : ''}></td><td><span class="pool-name"><span class="asset-icon ${esc(assetClass)}" aria-hidden="true">${esc(symbol === 'ETH' ? 'Ξ' : symbol === 'WBTC' ? '₿' : symbol.slice(0, 1))}</span>${esc(amount)} ${esc(symbol)}</span><a class="pool-address mono" href="https://etherscan.io/address/${row.address}" target="_blank" rel="noopener noreferrer">${short(row.address)}</a></td><td class="numeric number-cached" title="${esc(row.cachedFeeTORN)} TORN">${row.cachedFeeTORN === undefined ? '—' : number(row.cachedFeeTORN)}</td><td class="numeric number-current" title="${esc(row.freshFeeTORN)} TORN">${row.freshFeeTORN === undefined ? '—' : number(row.freshFeeTORN)}</td><td class="numeric"><span class="deviation ${deviationClass}">${esc(row.deviation || '—')}</span></td><td class="age">${ageText(row.age)}</td><td><span class="status-label ${row.error ? 'error' : row.due ? '' : 'neutral'}" ${row.error ? `title="${esc(row.error)}"` : ''}>${status}</span></td></tr>`
  }).join('') : `<tr><td colspan="7" class="empty-table" data-i18n="当前筛选下没有需要显示的池子">${t('当前筛选下没有需要显示的池子')}</td></tr>`
  $('tableCount').textContent = t('{count} 个池子 · 费用单位 TORN', { count: rows.length })
  const allowed = rows.filter(eligible)
  $('selectVisible').checked = allowed.length > 0 && allowed.every(row => state.selected.has(row.address))
  $('selectVisible').indeterminate = allowed.some(row => state.selected.has(row.address)) && !$('selectVisible').checked
  $('selectVisible').disabled = !allowed.length || state.busy
}

function renderSelection() {
  const selected = (state.snapshot?.rows || []).filter(row => state.selected.has(row.address))
  $('selectedCount').innerHTML = `${selected.length} <span>${t('个', { count: selected.length })}</span>`
  $('selectionTags').innerHTML = selected.slice(0, 8).map(row => `<span class="selection-tag">${esc(number(row.denomination, 6))} ${esc(row.symbol)}</span>`).join('') + (selected.length > 8 ? `<span class="selection-tag">${t('另 {count} 个', { count: selected.length - 8 })}</span>` : '')
  const pending = pendingRecords().length > 0
  const button = $('previewButton')
  button.disabled = !state.fresh || !selected.length || state.busy || state.loading || pending
  button.classList.toggle('is-busy', state.busy)
  button.textContent = state.busy ? t('正在准备交易') : pending ? t('等待上一笔交易确认') : !state.snapshot ? t('等待链上数据') : !state.fresh ? t('请先刷新链上数据') : !selected.length ? t('选择要更新的池子') : !state.account ? t('连接钱包并预览') : state.chainId !== 1n ? t('切换至主网并预览') : t('预览更新 {count} 个池子', { count: selected.length })
  $('walletButton').textContent = state.account ? short(state.account) : t('连接钱包')
  $('refreshButton').disabled = state.loading || state.busy
  $('onlyDue').disabled = state.busy
  $('selectDueButton').disabled = state.busy
  document.querySelectorAll('[data-scope]').forEach(button => { button.disabled = state.busy })
}

async function refresh({ resetSelection = false, quiet = false } = {}) {
  if (state.loading) return
  state.loading = true
  $('refreshButton').disabled = true
  $('refreshButton').classList.add('is-loading')
  renderSelection()
  try {
    const connection = await connectAndRead(config)
    const previous = state.provider
    state.provider = connection.provider
    state.snapshot = connection.snapshot
    state.fresh = true
    previous?.destroy()
    const valid = new Set(state.snapshot.rows.filter(eligible).map(row => row.address))
    state.selected = new Set([...state.selected].filter(address => valid.has(address)))
    if (resetSelection || !state.manual) chooseDue()
    const errors = state.snapshot.rows.filter(row => hasProtocolFee(row) && row.error).length
    notice(errors ? '{count} 个池子暂时读取失败，已停用这些池子的更新选项。其他池子可继续操作。' : '', { count: errors })
    renderMetrics(); renderTable()
    if (!quiet) await checkTransactions()
  } catch (error) {
    state.fresh = false
    notice('链上数据读取失败：{message}\n请稍后点击“刷新数据”。', { message: humanWalletError(error) })
    $('verifiedLabel').textContent = t('合约核对未完成')
    if (!state.snapshot) $('poolRows').innerHTML = `<tr><td colspan="7" class="empty-table" data-i18n="暂时无法读取主网数据，请点击“刷新数据”重试。">${t('暂时无法读取主网数据，请点击“刷新数据”重试。')}</td></tr>`
    else renderMetrics()
  } finally {
    state.loading = false; $('refreshButton').disabled = false
    $('refreshButton').classList.remove('is-loading'); renderSelection()
  }
}

function addWallet(detail) {
  if (!detail?.provider || typeof detail.provider.request !== 'function') return
  const id = detail.info?.uuid || detail.provider
  if ([...state.wallets.values()].some(wallet => wallet.provider === detail.provider)) return
  state.wallets.set(id, { provider: detail.provider, name: String(detail.info?.name || t('浏览器钱包')).slice(0, 60) })
  if ($('walletDialog').open) renderWalletList()
}
function discoverWallets() {
  window.addEventListener('eip6963:announceProvider', event => addWallet(event.detail))
  window.dispatchEvent(new Event('eip6963:requestProvider'))
  setTimeout(() => {
    const legacy = window.ethereum?.providers || (window.ethereum ? [window.ethereum] : [])
    if (window.okxwallet && typeof window.okxwallet.request === 'function') legacy.push(window.okxwallet)
    for (const provider of legacy) {
      addWallet({ provider, info: { name: provider.isOkxWallet || provider.isOKExWallet ? 'OKX Wallet' : provider.isMetaMask ? t('MetaMask / 浏览器钱包') : t('浏览器钱包') } })
    }
  }, 200)
}
function renderWalletList() {
  $('walletList').replaceChildren()
  for (const wallet of state.wallets.values()) {
    const name = translateMessage(wallet.name)
    const button = document.createElement('button')
    button.className = 'wallet-option'
    const icon = document.createElement('span'); icon.className = 'wallet-monogram'; icon.textContent = name.slice(0, 1)
    const label = document.createElement('span'); label.textContent = name
    const caption = document.createElement('small'); caption.textContent = t('使用此浏览器钱包连接'); label.append(caption)
    button.append(icon, label)
    button.addEventListener('click', () => connectWallet(wallet, button))
    $('walletList').append(button)
  }
  if (!state.messages.walletMessage) $('walletMessage').textContent = state.wallets.size ? '' : t('未检测到浏览器钱包。请在安装了 MetaMask、Rabby 或 OKX 等钱包扩展的浏览器中打开本页。')
  $('disconnectButton').hidden = !state.account
}
function openWalletDialog(after = false) {
  connectAfterSelect = after
  delete state.messages.walletMessage
  renderWalletList(); $('walletDialog').showModal()
  window.dispatchEvent(new Event('eip6963:requestProvider'))
}
function cleanupWalletListeners() {
  if (!state.injected || !state.walletListeners) return
  for (const [event, handler] of Object.entries(state.walletListeners)) state.injected.removeListener?.(event, handler)
  state.walletListeners = null
}
function invalidatePreview(message) {
  state.preview = null
  if ($('previewDialog').open && !state.busy) $('previewDialog').close()
  if (message) toast(message)
}
async function connectWallet(wallet, button) {
  button.disabled = true; setMessage('walletMessage', t('请在钱包中允许连接…'))
  try {
    const account = await walletAccount(wallet.provider, true)
    const chainId = BigInt(await wallet.provider.request({ method: 'eth_chainId' }))
    cleanupWalletListeners(); state.injected = wallet.provider; state.account = account; state.chainId = chainId
    const accountsChanged = accounts => {
      state.account = accounts?.[0] ? globalThis.ethers.getAddress(accounts[0]) : null
      invalidatePreview(t('钱包账户已变化，请重新预览。')); renderSelection()
    }
    const chainChanged = chain => { state.chainId = BigInt(chain); invalidatePreview(t('钱包网络已变化，请重新预览。')); renderSelection() }
    const disconnect = () => { state.account = null; state.chainId = null; invalidatePreview(); renderSelection() }
    state.walletListeners = { accountsChanged, chainChanged, disconnect }
    for (const [event, handler] of Object.entries(state.walletListeners)) state.injected.on?.(event, handler)
    $('walletDialog').close(); renderSelection()
    if (connectAfterSelect) { connectAfterSelect = false; await previewSelected() }
    else toast(chainId === 1n ? t('钱包已连接') : t('钱包已连接，更新前请切换至 Ethereum 主网'))
  } catch (error) { setMessage('walletMessage', humanWalletError(error)) }
  finally { button.disabled = false }
}
async function requireMainnet() {
  if (state.chainId === 1n) return
  await state.injected.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x1' }] })
  state.chainId = BigInt(await state.injected.request({ method: 'eth_chainId' }))
  await assertWalletMainnet(state.injected, state.account)
}
function renderPreviewContent(preview) {
  if (!preview) return
  $('previewContent').innerHTML = `<div class="preview-summary"><strong>${t('刷新 {count} 个池子', { count: preview.addresses.length })}</strong><p>${t('按交易执行时的链上 TWAP 重新计算协议费用，更新所有选中的缓存。')}</p><div class="preview-pools">${preview.rows.map(row => `<span>${esc(number(row.denomination, 6))} ${esc(row.symbol)}</span>`).join('')}</div></div><dl class="preview-detail"><div><dt>${t('网络')}</dt><dd>${t('Ethereum 主网')}</dd></div><div><dt>${t('签名钱包')}</dt><dd class="mono" title="${preview.account}">${short(preview.account)}</dd></div><div><dt>${t('目标合约')}</dt><dd><a class="mono" href="https://etherscan.io/address/${preview.to}" target="_blank" rel="noopener noreferrer">${short(preview.to)}</a></dd></div><div><dt>${t('调用方法')}</dt><dd class="mono">updateFees(address[])</dd></div><div><dt>${t('ETH 转账金额')}</dt><dd>0 ETH</dd></div><div><dt>${t('估算 GAS 费用')}</dt><dd>${t('约 {amount} ETH', { amount: number(preview.estimatedCostETH, 8) })}</dd></div><div><dt>${t('含缓冲的参考值')}</dt><dd>${t('约 {amount} ETH', { amount: number(preview.bufferedCostETH, 8) })}</dd></div><div><dt>${t('预览读取区块')}</dt><dd class="mono">${number(preview.blockNumber, 0)}</dd></div></dl><details class="calldata-details"><summary>${t('查看交易 calldata')}</summary><code>${preview.data}</code></details>`
}

async function previewSelected() {
  if (state.busy || !state.fresh || !state.selected.size || pendingRecords().length) return
  if (!state.account || !state.injected) { openWalletDialog(true); return }
  state.busy = true; renderSelection(); renderTable(); notice('')
  try {
    await requireMainnet()
    const preview = await prepareUpdate(state.provider, state.injected, [...state.selected], config)
    state.preview = preview
    state.review = preview
    renderPreviewContent(preview)
    setMessage('previewMessage', t('最终 GAS 单价由钱包设置。确认后，请等待链上回执。'))
    $('previewMessage').classList.remove('error')
    $('sendButton').disabled = false; $('sendButton').textContent = t('在钱包中确认')
    $('previewDialog').showModal()
  } catch (error) { notice(humanWalletError(error)) }
  finally { state.busy = false; renderSelection(); renderTable() }
}

async function sendPreview() {
  if (state.busy || !state.preview || pendingRecords().length) return
  const preview = state.preview
  state.busy = true; $('sendButton').disabled = true; $('sendButton').classList.add('is-busy')
  $('sendButton').textContent = t('等待钱包确认'); setMessage('previewMessage', t('请在钱包中核对目标合约和 GAS，再确认交易。'))
  $('previewMessage').classList.remove('error'); renderSelection()
  try {
    const record = await submitUpdate(state.provider, state.injected, preview)
    record.poolLabels = preview.rows.map(row => `${number(row.denomination, 6)} ${row.symbol}`)
    state.records.unshift(record); state.preview = null; saveRecords(); renderTransactions()
    $('previewDialog').close(); toast('交易已提交，正在等待链上确认')
    await checkTransactions()
  } catch (error) {
    setMessage('previewMessage', humanWalletError(error))
    $('previewMessage').classList.add('error')
    // Rejected or stale requests require a fresh preview before any new wallet prompt.
    state.preview = null; $('sendButton').textContent = t('请返回重新预览')
  } finally {
    state.busy = false; $('sendButton').classList.remove('is-busy')
    $('sendButton').disabled = !state.preview; renderSelection(); renderTable()
  }
}

function saveRecords() {
  state.records = state.records.slice(0, 20)
  try { localStorage.setItem(storeKey, JSON.stringify(state.records)) } catch { toast('浏览器未能保存交易记录，请保留钱包中的交易哈希。') }
}
function loadRecords() {
  try {
    const value = JSON.parse(localStorage.getItem(storeKey) || '[]')
    if (Array.isArray(value)) state.records = value.filter(record => /^0x[0-9a-fA-F]{64}$/.test(record.hash) && record.to?.toLowerCase() === TARGET.proxy && record.chainId === '1' && Array.isArray(record.addresses)).slice(0, 20)
  } catch {}
}
function renderTransactions() {
  $('transactionsSection').hidden = !state.records.length
  const names = { submitted: t('已提交，等待出块'), confirming: t('已出块，等待确认'), confirmed: t('已确认并核对缓存'), 'chain-confirmed': t('交易已确认，缓存待核对'), reverted: t('交易已回滚'), 'verification-failed': t('需要核对交易结果'), replaced: t('原交易已被替换或取消'), 'tracking-paused': t('已解除等待，原交易结果待核对') }
  $('transactionRows').innerHTML = state.records.map(record => {
    const pending = isPending(record)
    const failed = ['reverted', 'verification-failed', 'replaced', 'tracking-paused'].includes(record.status)
    const title = pending && record.checkError ? t('交易状态查询暂不可用') : names[record.status] || t('状态待检查')
    const caption = `${t('{count} 个池子', { count: record.addresses.length })} · ${short(record.account)}${record.status === 'confirming' && !record.checkError ? ` · ${t('{count}/2 次确认', { count: record.confirmations || 1 })}` : ''}${record.gasCostETH ? ` · GAS ${number(record.gasCostETH, 8)} ETH` : ''}`
    return `<div class="transaction-row"><div class="transaction-summary"><span class="transaction-icon ${pending ? 'pending' : failed ? 'failed' : ''}" aria-hidden="true">${pending ? '◷' : failed ? '!' : '✓'}</span><div><div class="transaction-title">${esc(title)}</div><p class="transaction-caption">${esc(caption)}</p>${record.checkError ? `<p class="transaction-caption">${t('状态读取暂时失败，稍后重试')}</p>` : ''}${record.status === 'chain-confirmed' ? `<p class="transaction-caption">${t('链上交易已成功，可继续更新。历史缓存暂时无法核对，可点击“检查状态”重试。')}</p>` : ''}${record.message ? `<p class="transaction-caption">${esc(translateMessage(record.message))}</p>` : ''}</div></div><a class="transaction-link" href="https://etherscan.io/tx/${record.hash}" target="_blank" rel="noopener noreferrer">${short(record.hash)} · Etherscan</a>${record.status === 'submitted' ? `<button class="text-button release-wait" data-release="${esc(record.hash)}">${t('已在钱包取消？解除等待')}</button>` : ''}</div>`
  }).join('')
  renderSelection()
}
async function checkTransactions({ recheckConfirmed = false } = {}) {
  if (state.checking || !state.provider) return
  state.checking = true
  // Tracking owns its providers so a concurrent snapshot refresh cannot destroy
  // an in-flight receipt check. Keep the backup independent of snapshot health.
  const providers = config.rpcUrls.map(makeProvider)
  let confirmed = false, cachesVerified = false
  try {
    for (const record of state.records.filter(record => isTracked(record) || recheckConfirmed && record.status === 'chain-confirmed')) {
      try {
        const outcome = await inspectUpdateWithFallback(providers, record, 2)
        if (record.status === 'chain-confirmed' && isPending(outcome)) { record.checkError = true; continue }
        if (record.status === 'tracking-paused' && outcome.status === 'submitted') outcome.status = 'tracking-paused'
        if (outcome.status !== 'tracking-paused') delete record.message
        Object.assign(record, outcome); delete record.checkError
        if (outcome.status === 'confirmed' || outcome.status === 'chain-confirmed') confirmed = true
        if (outcome.status === 'confirmed') cachesVerified = true
      } catch { record.checkError = true }
    }
    saveRecords()
  } finally { providers.forEach(provider => provider.destroy()); state.checking = false; renderTransactions() }
  if (confirmed) { toast(cachesVerified ? '交易已确认，费用缓存核对通过' : '交易已确认，可以继续更新'); await refresh({ resetSelection: true, quiet: true }) }
}

function renderLanguage() {
  applyStaticTranslations()
  $('languageButton').textContent = getLanguage() === 'zh' ? 'EN' : '中文'
  $('languageButton').title = getLanguage() === 'zh' ? 'Switch to English' : '切换到中文'
  renderMetrics(); renderTable(); renderTransactions(); renderSelection()
  if ($('walletDialog').open) renderWalletList()
  if ($('previewDialog').open) {
    renderPreviewContent(state.review)
    $('sendButton').textContent = state.busy ? t('等待钱包确认') : state.preview ? t('在钱包中确认') : t('请返回重新预览')
  }
  if (state.notice) notice(state.notice.key, state.notice.parameters, state.notice.success)
  for (const [id, message] of Object.entries(state.messages)) $(id).textContent = t(message.key, message.parameters)
  if (state.toast && !$('toast').hidden) $('toast').textContent = t(state.toast.key, state.toast.parameters)
}
$('languageButton').addEventListener('click', () => {
  setLanguage(getLanguage() === 'zh' ? 'en' : 'zh')
  renderLanguage()
})

$('refreshButton').addEventListener('click', () => refresh())
$('walletButton').addEventListener('click', () => openWalletDialog())
$('previewButton').addEventListener('click', previewSelected)
$('sendButton').addEventListener('click', sendPreview)
$('checkTransactions').addEventListener('click', () => checkTransactions({ recheckConfirmed: true }))
$('transactionRows').addEventListener('click', async event => {
  const button = event.target.closest('[data-release]')
  if (!button || state.busy) return
  const record = state.records.find(item => item.hash === button.dataset.release)
  if (!record || record.status !== 'submitted') return
  releaseHash = record.hash
  $('releaseDialog').showModal()
})
$('confirmRelease').addEventListener('click', async () => {
  const record = state.records.find(item => item.hash === releaseHash)
  $('releaseDialog').close(); releaseHash = null
  if (!record || record.status !== 'submitted' || state.busy) return
  // Keep checking the old hash even after the user explicitly releases the lock.
  record.status = 'tracking-paused'
  record.message = t('已手动解除网页等待；仍会检查原交易回执，不代表链上取消已确认。')
  saveRecords(); renderTransactions(); invalidatePreview()
  toast('已解除等待，请刷新数据后重新预览')
  await refresh({ resetSelection: false })
})
$('cancelPreview').addEventListener('click', () => { if (!state.busy) $('previewDialog').close() })
$('disconnectButton').addEventListener('click', () => {
  cleanupWalletListeners(); state.injected = null; state.account = null; state.chainId = null; invalidatePreview()
  $('walletDialog').close(); renderSelection(); toast('已断开网页连接')
})
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => {
  if (!state.busy) $(button.dataset.close).close()
}))
for (const id of ['previewDialog', 'walletDialog']) $(id).addEventListener('cancel', event => { if (state.busy) event.preventDefault() })
document.querySelectorAll('[data-scope]').forEach(button => button.addEventListener('click', () => {
  if (state.busy) return
  state.filter = button.dataset.scope
  document.querySelectorAll('[data-scope]').forEach(item => { item.classList.toggle('active', item === button); item.setAttribute('aria-pressed', String(item === button)) })
  chooseDue(); renderMetrics(); renderTable(); renderSelection()
}))
$('onlyDue').addEventListener('change', event => { state.onlyDue = event.target.checked; chooseDue(); renderTable(); renderSelection() })
$('selectDueButton').addEventListener('click', () => { chooseDue(); renderTable(); renderSelection() })
$('selectVisible').addEventListener('change', event => {
  state.manual = true; state.selected = new Set(event.target.checked ? visibleRows().filter(eligible).map(row => row.address) : [])
  renderTable(); renderSelection()
})
$('poolRows').addEventListener('change', event => {
  const address = event.target.dataset.pool
  if (!address) return
  state.manual = true
  if (event.target.checked) state.selected.add(address); else state.selected.delete(address)
  renderTable(); renderSelection()
})
window.addEventListener('error', () => { if (!state.snapshot) notice('页面初始化未完成，请刷新页面后重试。') })
loadRecords(); renderLanguage(); discoverWallets(); renderTransactions(); refresh({ resetSelection: true })
setInterval(() => { if (!state.busy && !$('previewDialog').open && document.visibilityState === 'visible') refresh({ quiet: true }) }, 60000)
setInterval(() => { if (trackedRecords().length) checkTransactions() }, 5000)
