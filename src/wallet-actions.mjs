import { t, translateMessage } from './i18n.mjs'
import { TARGET } from './shared/protocol.mjs'
import { FEE_ABI, readSnapshot, verifyIdentity } from './shared/reader.mjs'
import { hasProtocolFee } from './pool-selection.mjs'

const { Interface, getAddress, formatEther, toBeHex } = globalThis.ethers
const iface = new Interface(FEE_ABI)

export class WalletChangedError extends Error {}

export async function walletAccount(provider, requestAccess = false) {
  const accounts = await provider.request({ method: requestAccess ? 'eth_requestAccounts' : 'eth_accounts' })
  if (!accounts?.length) throw new WalletChangedError(t('请先连接浏览器钱包。'))
  return getAddress(accounts[0])
}

export async function assertWalletMainnet(provider, expectedAccount) {
  const chainId = BigInt(await provider.request({ method: 'eth_chainId' }))
  if (chainId !== 1n) throw new WalletChangedError(t('请将钱包切换到 Ethereum 主网后重试。'))
  const account = await walletAccount(provider)
  if (expectedAccount && account.toLowerCase() !== expectedAccount.toLowerCase()) {
    throw new WalletChangedError(t('钱包账户已变化，请重新预览交易。'))
  }
  return account
}

function normalizeAddresses(addresses) {
  if (!Array.isArray(addresses) || addresses.length < 1 || addresses.length > 50) throw new Error(t('请选择需要更新的池子。'))
  return [...new Set(addresses.map(address => getAddress(address)))].sort()
}

export async function prepareUpdate(rpcProvider, injectedProvider, addresses, config) {
  const account = await assertWalletMainnet(injectedProvider)
  const selected = normalizeAddresses(addresses)
  const snapshot = await readSnapshot(rpcProvider, config)
  const rows = selected.map(address => {
    const row = snapshot.rows.find(item => item.address === address)
    if (!row || row.error) throw new Error(t('所选池子的状态无法核对，请刷新数据后重试。'))
    if (!hasProtocolFee(row) || (row.cachedFeeWei === '0' && row.freshFeeWei === '0')) throw new Error(t('所选池子的协议费用为零，无需支付 GAS 刷新。'))
    return row
  })
  const data = iface.encodeFunctionData('updateFees', [selected])
  const request = { from: account, to: getAddress(TARGET.proxy), value: 0n, data }
  await rpcProvider.call(request)
  const gasEstimate = await rpcProvider.estimateGas(request)
  const gasLimit = (gasEstimate * 120n + 99n) / 100n
  const block = await rpcProvider.getBlock('latest')
  if (block?.baseFeePerGas == null) throw new Error(t('暂时无法取得主网 GAS 数据，请稍后重试。'))
  const suggested = BigInt(await rpcProvider.send('eth_maxPriorityFeePerGas', []))
  const priority = suggested > 10000000n ? suggested : 10000000n
  const currentGasPrice = block.baseFeePerGas + priority
  const bufferedGasPrice = block.baseFeePerGas * 2n + priority
  const balance = await rpcProvider.getBalance(account)
  if (balance < gasEstimate * currentGasPrice) throw new Error(t('钱包 ETH 余额不足以支付估算的 GAS 费用。'))
  return {
    account, addresses: selected, rows, data, to: request.to, value: '0',
    gasEstimate: gasEstimate.toString(), gasLimit: gasLimit.toString(),
    estimatedCostETH: formatEther(gasEstimate * currentGasPrice),
    bufferedCostETH: formatEther(gasLimit * bufferedGasPrice),
    gasPriceGwei: globalThis.ethers.formatUnits(currentGasPrice, 'gwei'),
    blockNumber: snapshot.blockNumber, timestamp: snapshot.timestamp,
    preparedAt: Date.now(), walletSelectedFees: true
  }
}

export async function submitUpdate(rpcProvider, injectedProvider, preview) {
  const account = await assertWalletMainnet(injectedProvider, preview.account)
  if (Date.now() - preview.preparedAt > 120000) throw new WalletChangedError(t('交易预览已超过 2 分钟，请重新预览最新数据。'))
  await verifyIdentity(rpcProvider, 'latest')
  const addresses = normalizeAddresses(preview.addresses)
  const data = iface.encodeFunctionData('updateFees', [addresses])
  if (data !== preview.data || preview.to.toLowerCase() !== TARGET.proxy || preview.value !== '0') throw new Error(t('交易预览不一致，请重新读取页面。'))
  const contract = new globalThis.ethers.Contract(TARGET.proxy, FEE_ABI, rpcProvider)
  for (const row of preview.rows) {
    const updated = await contract.instanceFeeUpdated(row.address)
    if (Number(updated) !== row.updatedAt) throw new WalletChangedError(t('已有池子的缓存被其他人刷新，请重新预览，避免重复支付 GAS。'))
  }
  const request = {
    from: account, to: getAddress(TARGET.proxy), value: '0x0', data,
    gas: toBeHex(BigInt(preview.gasLimit)), chainId: '0x1'
  }
  await assertWalletMainnet(injectedProvider, account)
  // Only this method requests a transaction. The extension chooses fees and obtains user confirmation.
  const hash = await injectedProvider.request({ method: 'eth_sendTransaction', params: [request] })
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error(t('钱包未返回有效交易哈希，请先在钱包中检查交易状态。'))
  return { hash, account, addresses, data, to: request.to, chainId: '1', status: 'submitted', submittedAt: Date.now() }
}

export async function inspectUpdate(rpcProvider, record, confirmations = 2) {
  const receipt = await rpcProvider.getTransactionReceipt(record.hash)
  if (!receipt) {
    const tx = await rpcProvider.getTransaction(record.hash)
    // Remember only an exact, observed nonce; never guess from pending count.
    const nonce = tx && tx.from.toLowerCase() === record.account.toLowerCase()
      ? tx.nonce : record.nonce
    if (Number.isSafeInteger(nonce) && nonce >= 0) {
      const head = await rpcProvider.getBlockNumber()
      const safeBlock = Math.max(0, head - Math.max(1, confirmations) + 1)
      const minedNonce = await rpcProvider.getTransactionCount(record.account, safeBlock)
      if (minedNonce > nonce) {
        // Recheck original receipt to avoid a race while the block is mined.
        const original = await rpcProvider.getTransactionReceipt(record.hash)
        if (!original) return { status: 'replaced', nonce, confirmations: 0,
          message: t('原交易的 nonce 已被另一笔链上交易使用（可能是取消或加速替换）。请核对钱包记录及最新费用。') }
        return { status: 'confirming', nonce, confirmations: 0 }
      }
      return { status: record.status === 'tracking-paused' ? 'tracking-paused' : 'submitted', nonce, confirmations: 0 }
    }
    return { status: record.status === 'tracking-paused' ? 'tracking-paused' : 'submitted', confirmations: 0 }
  }
  const head = await rpcProvider.getBlockNumber()
  const count = Math.max(0, head - receipt.blockNumber + 1)
  if (receipt.status !== 1) return { status: 'reverted', confirmations: count, gasCostETH: formatEther(receipt.gasUsed * receipt.gasPrice) }
  if (count < confirmations) return { status: 'confirming', confirmations: count }
  const [tx, block] = await Promise.all([rpcProvider.getTransaction(record.hash), rpcProvider.getBlock(receipt.blockNumber)])
  if (!block || block.hash !== receipt.blockHash || !tx) return { status: 'confirming', confirmations: count }
  if (tx.to?.toLowerCase() !== TARGET.proxy || tx.value !== 0n || tx.data !== record.data ||
      tx.from.toLowerCase() !== record.account.toLowerCase() || tx.chainId !== 1n) {
    return { status: 'verification-failed', confirmations: count, message: t('交易目标或内容与预览不一致，请在区块浏览器中核对。') }
  }
  const events = receipt.logs.filter(log => log.address.toLowerCase() === TARGET.proxy)
    .map(log => { try { return iface.parseLog(log) } catch { return null } })
    .filter(log => log?.name === 'FeeUpdated')
  if (events.length !== record.addresses.length) return { status: 'verification-failed', confirmations: count, message: t('更新事件数量与预期不符。') }
  const eventFees = []
  for (const address of record.addresses) {
    const matches = events.filter(item => item.args.instance.toLowerCase() === address.toLowerCase())
    if (matches.length !== 1) return { status: 'verification-failed', confirmations: count, message: t('更新事件数量与预期不符。') }
    eventFees.push({ address, feeTORN: formatEther(matches[0].args.newFee), updatedAt: block.timestamp })
  }
  // Inclusion, calldata and events prove execution. Historical state reads are a
  // separate check: an RPC without archive access must not keep this tx pending.
  const included = { confirmations: count, blockNumber: receipt.blockNumber,
    gasCostETH: formatEther(receipt.gasUsed * receipt.gasPrice), eventFees }
  const contract = new globalThis.ethers.Contract(TARGET.proxy, FEE_ABI, rpcProvider)
  const updatedFees = []
  for (const address of record.addresses) {
    const event = events.filter(item => item.args.instance.toLowerCase() === address.toLowerCase())
    let fee, updated
    try {
      [fee, updated] = await Promise.all([
        contract.instanceFee(address, { blockTag: receipt.blockNumber }),
        contract.instanceFeeUpdated(address, { blockTag: receipt.blockNumber })
      ])
    } catch {
      return { ...included, status: 'chain-confirmed', cacheVerified: false }
    }
    if (event.length !== 1 || fee !== event[0].args.newFee || Number(updated) !== block.timestamp) {
      return { status: 'verification-failed', confirmations: count, message: t('回执事件与缓存状态不一致。') }
    }
    updatedFees.push({ address, feeTORN: formatEther(fee), updatedAt: Number(updated) })
  }
  return { ...included, status: 'confirmed', cacheVerified: true, updatedFees }
}

export async function inspectUpdateWithFallback(providers, record, confirmations = 2) {
  let progress, failure
  for (const provider of providers) {
    try {
      if ((await provider.getNetwork()).chainId !== TARGET.chainId) throw new Error('Wrong chain: Ethereum mainnet required')
      const result = await inspectUpdate(provider, record, confirmations)
      if (!isPending(result) && result.status !== 'tracking-paused') return result
      if (!progress || result.confirmations > progress.confirmations) progress = result
    } catch (error) { failure = error }
  }
  if (progress) return progress
  throw failure || new Error('No transaction RPC available')
}

export function isPending(record) { return ['submitted', 'confirming'].includes(record.status) }
export function isTracked(record) { return isPending(record) || record.status === 'tracking-paused' }

export function humanWalletError(error) {
  const code = error?.code ?? error?.info?.error?.code
  if (code === 4001 || code === 'ACTION_REJECTED') return t('你已取消钱包请求，页面没有继续提交交易。')
  if (code === -32002) return t('钱包中已有待处理请求，请先打开钱包完成或取消。')
  if (code === 4900 || code === 4901) return t('钱包连接已断开，请重新连接并切换到 Ethereum 主网。')
  if (code === 'INSUFFICIENT_FUNDS') return t('钱包 ETH 余额不足以支付 GAS。')
  if (code === 'CALL_EXCEPTION') return t('合约模拟未通过。请刷新数据，或减少所选池子后重试。')
  const text = translateMessage(error?.shortMessage || error?.message || '操作未完成，请稍后重试。')
  return text.replace(/https?:\/\/[^\s"')]+/g, '[RPC]').replace(/0x[a-fA-F0-9]{64,}/g, t('[交易数据]')).slice(0, 260)
}
