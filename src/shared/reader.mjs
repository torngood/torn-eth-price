const { Contract, FetchRequest, JsonRpcProvider, formatEther, formatUnits, getAddress, keccak256 } = globalThis.ethers
import { TARGET, IDENTITY } from './protocol.mjs'
import { decideRefresh, deviationPercent } from './policy.mjs'

const identity = IDENTITY
export const FEE_ABI = [
  'function torn() view returns (address)',
  'function registry() view returns (address)',
  'function uniswapTornPoolSwappingFee() view returns (uint24)',
  'function uniswapTimePeriod() view returns (uint32)',
  'function updateFeeTimeLimit() view returns (uint24)',
  'function instanceFee(address) view returns (uint160)',
  'function instanceFeeUpdated(address) view returns (uint256)',
  'function calculatePoolFee(address) view returns (uint160)',
  'function updateFees(address[])',
  'event FeeUpdated(address indexed instance, uint256 newFee)'
]
const REGISTRY_ABI = [
  'function getAllInstances() view returns (tuple(address addr, tuple(bool isERC20, address token, uint8 state, uint24 uniswapPoolSwappingFee, uint32 protocolFeePercentage) instance)[])'
]
const TOKEN_ABI = ['function symbol() view returns(string)', 'function decimals() view returns(uint8)']
const INSTANCE_ABI = ['function denomination() view returns(uint256)']
const FACTORY_ABI = ['function getPool(address,address,uint24) view returns(address)']

export class SafetyError extends Error {}
export class DeferredError extends Error {}

export function safeError(error) {
  const message = error?.shortMessage || error?.reason || error?.message || String(error)
  return message.replace(/https?:\/\/[^\s"')]+/g, '[RPC URL]')
    .replace(/0x[a-fA-F0-9]{64,}/g, '[hex data]').slice(0, 260)
}

export function makeProvider(url) {
  const request = new FetchRequest(url)
  request.timeout = 15000
  return new JsonRpcProvider(request, undefined, { batchMaxCount: 20, cacheTimeout: -1, polling: true, pollingInterval: 4000 })
}

export async function verifyIdentity(provider, blockTag) {
  if (BigInt(await provider.send('eth_chainId', [])) !== TARGET.chainId) throw new SafetyError('Wrong chain: Ethereum mainnet (chain ID 1) required')
  const storage = await provider.getStorage(TARGET.proxy, TARGET.implementationSlot, blockTag)
  const implementation = getAddress('0x' + storage.slice(-40))
  if (implementation.toLowerCase() !== TARGET.implementation) throw new SafetyError('FeeManager implementation changed; review verified source before updating')
  const [proxyCode, implementationCode] = await Promise.all([
    provider.getCode(TARGET.proxy, blockTag), provider.getCode(implementation, blockTag)
  ])
  if (keccak256(proxyCode) !== identity.proxyCodeHash || keccak256(implementationCode) !== identity.implementationCodeHash) {
    throw new SafetyError('FeeManager bytecode does not match the reviewed deployment')
  }
  const contract = new Contract(TARGET.proxy, FEE_ABI, provider)
  const [torn, registry] = await Promise.all([contract.torn({ blockTag }), contract.registry({ blockTag })])
  if (torn.toLowerCase() !== TARGET.torn || registry.toLowerCase() !== TARGET.registry) {
    throw new SafetyError('Unexpected TORN or InstanceRegistry address')
  }
  return contract
}

async function mapLimited(items, concurrency, fn) {
  const result = new Array(items.length)
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      result[index] = await fn(items[index], index)
    }
  }))
  return result
}

export async function readSnapshot(provider, config) {
  const block = await provider.getBlock('latest')
  if (!block) throw new Error('RPC returned no latest block')
  const contract = await verifyIdentity(provider, block.number)
  const blockTag = block.number
  const registry = new Contract(TARGET.registry, REGISTRY_ABI, provider)
  const [instances, period, automaticLimit, swappingFee] = await Promise.all([
    registry.getAllInstances({ blockTag }), contract.uniswapTimePeriod({ blockTag }),
    contract.updateFeeTimeLimit({ blockTag }), contract.uniswapTornPoolSwappingFee({ blockTag })
  ])
  const factory = new Contract(TARGET.uniswapFactory, FACTORY_ABI, provider)
  const tornWethPool = await factory.getPool(TARGET.torn, TARGET.weth, swappingFee, { blockTag })
  const tokenMetadata = new Map()
  async function metadata(address) {
    const key = address.toLowerCase()
    if (!tokenMetadata.has(key)) {
      const token = new Contract(address, TOKEN_ABI, provider)
      tokenMetadata.set(key, Promise.all([token.symbol({ blockTag }), token.decimals({ blockTag })])
        .then(([symbol, decimals]) => ({ symbol, decimals: Number(decimals) })))
    }
    return tokenMetadata.get(key)
  }
  const selected = instances.filter(item => Number(item.instance.state) === 1 && (config.scope === 'all' || !item.instance.isERC20))
  const rows = await mapLimited(selected, 4, async item => {
    const address = getAddress(item.addr)
    const row = { address, token: item.instance.token, isERC20: item.instance.isERC20,
      protocolFeeBps: Number(item.instance.protocolFeePercentage) }
    try {
      const instance = new Contract(address, INSTANCE_ABI, provider)
      const [cached, fresh, updated, denomination, token] = await Promise.all([
        contract.instanceFee(address, { blockTag }), contract.calculatePoolFee(address, { blockTag }),
        contract.instanceFeeUpdated(address, { blockTag }), instance.denomination({ blockTag }),
        item.instance.isERC20 ? metadata(item.instance.token) : Promise.resolve({ symbol: 'ETH', decimals: 18 })
      ])
      Object.assign(row, {
        symbol: token.symbol, denomination: formatUnits(denomination, token.decimals),
        cachedFeeWei: cached.toString(), freshFeeWei: fresh.toString(),
        cachedFeeTORN: formatEther(cached), freshFeeTORN: formatEther(fresh),
        updatedAt: Number(updated), deviation: deviationPercent(cached, fresh),
        ...decideRefresh({ cachedFee: cached, freshFee: fresh, updatedAt: Number(updated), timestamp: block.timestamp }, config.policy)
      })
      if (!item.instance.isERC20 && fresh > 0n && row.protocolFeeBps > 0) {
        // Inferred from the contract's fee calculation; includes its integer rounding.
        row.impliedWethPerTorn = formatEther(denomination * 10n ** 18n * BigInt(row.protocolFeeBps) / (10000n * fresh))
      }
    } catch (error) {
      row.due = false
      row.reason = 'read-error'
      row.error = safeError(error)
    }
    return row
  })
  // A reorg during the read invalidates the whole snapshot rather than mixing states.
  if ((await provider.getBlock(block.number))?.hash !== block.hash) throw new Error('Snapshot block changed during read; retry')
  return {
    chainId: '1', feeManager: getAddress(TARGET.proxy), implementation: getAddress(TARGET.implementation),
    blockNumber: block.number, blockHash: block.hash, timestamp: block.timestamp,
    baseFeePerGas: block.baseFeePerGas?.toString(), scope: config.scope,
    twapSeconds: Number(period), automaticRefreshSeconds: Number(automaticLimit),
    tornWethPool, tornWethPoolFeeTier: Number(swappingFee),
    policy: config.policy, registeredInstances: instances.length, rows
  }
}

export async function connectAndRead(config) {
  const errors = []
  for (let index = 0; index < config.rpcUrls.length; index++) {
    const provider = makeProvider(config.rpcUrls[index])
    try {
      const snapshot = await readSnapshot(provider, config)
      return { provider, snapshot, rpcIndex: index }
    } catch (error) {
      provider.destroy()
      if (error instanceof SafetyError) throw error
      errors.push(`RPC ${index + 1}: ${safeError(error)}`)
    }
  }
  throw new Error('Unable to read a consistent snapshot. ' + errors.join('; '))
}

export async function gasParameters(provider, config) {
  const block = await provider.getBlock('latest')
  if (block?.baseFeePerGas == null) throw new DeferredError('No EIP-1559 base fee returned')
  let suggested
  try { suggested = BigInt(await provider.send('eth_maxPriorityFeePerGas', [])) } catch {
    throw new DeferredError('RPC priority estimate unavailable; waiting')
  }
  const maxPriorityFeePerGas = suggested > config.minPriority ? suggested : config.minPriority
  if (maxPriorityFeePerGas > config.maxPriority) throw new DeferredError('Network priority suggestion exceeds MAX_PRIORITY_GWEI; waiting')
  if (block.baseFeePerGas + maxPriorityFeePerGas > config.maxFee) throw new DeferredError('Base fee exceeds MAX_FEE_GWEI; waiting')
  const buffered = block.baseFeePerGas * 2n + maxPriorityFeePerGas
  return { type: 2, maxPriorityFeePerGas, maxFeePerGas: buffered < config.maxFee ? buffered : config.maxFee }
}

export function printSnapshot(snapshot) {
  console.log(`FeeManager ${snapshot.feeManager} | block ${snapshot.blockNumber} | scope ${snapshot.scope}`)
  console.log(`WETH/TORN pool ${snapshot.tornWethPool}; TWAP ${snapshot.twapSeconds}s; contract auto-refresh ${snapshot.automaticRefreshSeconds}s`)
  console.table(snapshot.rows.map(row => ({
    pool: `${row.denomination || '?'} ${row.symbol || row.address.slice(0, 10)}`,
    cachedTORN: row.cachedFeeTORN, calculatedTORN: row.freshFeeTORN,
    deviation: row.deviation, ageMinutes: row.age === undefined ? '?' : Math.floor(row.age / 60),
    action: row.due ? `UPDATE: ${row.reason}` : row.reason,
    ...(row.error ? { error: row.error } : {})
  })))
  const errors = snapshot.rows.filter(row => row.error).length
  console.log(`${snapshot.rows.filter(row => row.due).length} due; ${errors} read errors. Fees are TORN per withdrawal, not the DEX spot price.`)
}
