# Tornado protocol fee updater

[中文](README.md) · [Website](https://torngood.github.io/torn-eth-price/)

A static wallet interface for the Ethereum FeeManager at `0x5f6c97c6ad7bdd0ae7e0dd4ca33a4ed3fdabd4d7`. It refreshes cached TORN protocol fees calculated from on-chain TWAP prices. It does not set the Uniswap market price.

Use **EN / 中文** in the header to switch languages. The page remembers your choice. It opens on **ETH pools** and automatically selects only fee-bearing ETH pools due for refresh. Select other assets manually under **All assets**. Both views hide pools without protocol fees.

## Use the website

1. Open it in a browser with an injected wallet such as MetaMask, Rabby or OKX Wallet.
2. Wait for the contract identity check, then select pools and review cached versus calculated fees.
3. Connect your wallet and review the selected pools, target contract, calldata and estimated gas.
4. Confirm the transaction in your wallet. The ETH transfer value is zero; you pay the gas fee shown by your wallet.
5. After two confirmations, the page checks transaction contents and update events, then verifies cached values at the inclusion block. If historical state reads are unavailable, it shows **Transaction confirmed; cache check pending** and allows another update. Use **Check status** to retry the cache check.

Default selection applies only to fee-bearing ETH pools and uses the same rules for fee increases and decreases: at least 1% deviation after five minutes, or a nonzero cache older than one hour. Switching to **All assets** does not automatically select DAI, WBTC or other assets; those pools require manual selection.

Connecting or switching language does not submit a transaction. The page does not ask for private keys, recovery phrases, Tornado Notes or token approvals. Transaction hashes are stored in your own browser for status recovery. Switching accounts or networks invalidates a transaction preview.

If you cancel or speed up a pending transaction in your wallet, the page checks its observed nonce for a confirmed replacement. For older records with an unknown nonce, you can release the page’s waiting lock after checking your wallet. This does not cancel a transaction on-chain, and the original receipt remains tracked.

Receipt tracking has independent RPC connections and a fallback node, so refreshing pool data cannot destroy an active receipt query. Unreadable receipts remain unconfirmed; failed historical cache reads are reported separately from verified on-chain execution.

## Run locally

Requires Node.js 20 or newer:

```sh
npm ci
npm run build
npm run dev
```

Open `http://127.0.0.1:4173/` in your wallet browser. No `.env` or signing credentials are needed. All application scripts, including the pinned ethers build, are served locally; read-only chain queries use public RPC endpoints.

## Deploy and test

Pushes to `main` run tests, build `dist/` and deploy with GitHub Actions. Set the repository’s Pages source to **GitHub Actions**. Production contains static files only.

```sh
npm test
npm run test:browser
```

The browser test requires Chrome and Foundry Anvil. It runs an isolated Chrome profile and a simulated EIP-1193 wallet, with all browser RPC traffic redirected to a verified local mainnet fork. It covers both languages, persistence, filter order, account/network changes, cancellation, transaction confirmation, and unchanged selection/calldata when changing language. It does not use your real wallet or send mainnet transactions.

Runtime dependency: `ethers@6.18.0`. Development browser tests: `playwright-core@1.66.1`.
