# Tornado 协议费用钱包网页

[English](README.en.md) · [网页 / Website](https://torngood.github.io/torn-eth-price/)

右上角可在中文和 English 之间切换，页面会记住语言选择。默认显示 **ETH 池**，只自动勾选需要刷新的收费 ETH 池。其他资产需在 **全部资产** 中手动选择；两个列表均隐藏免协议费池。

独立静态网页。读取 Ethereum 主网 FeeManager 的缓存费用与当前合约计算值，支持通过浏览器钱包提交 `updateFees(address[])`。

目标合约：`0x5f6c97c6ad7bdd0ae7e0dd4ca33a4ed3fdabd4d7`。更新的是按 WETH/TORN 等 TWAP 计算的 TORN 协议扣费缓存；不是修改 Uniswap 市场价格。

## 在浏览器中使用

1. 在安装钱包扩展的浏览器中打开网页，例如 Chrome 中的 MetaMask、Rabby 或 OKX Wallet。页面通过 EIP-6963/EIP-1193 发现注入式钱包。
2. 等待显示「合约身份已核对」，查看缓存费用、当前计算费用、偏差及缓存时间。
3. 选择需要更新的池子。默认只选择绝对费用偏差达到 1%（且至少间隔 5 分钟）或缓存超过 1 小时的收费 ETH 池，涨跌使用相同规则。切换到「全部资产」不会自动勾选其他币种；DAI、WBTC 等收费池需手动勾选。
4. 点击「连接钱包并预览」或「预览更新」，核对目标合约、所选池子、calldata 和估算 GAS。
5. 点击「在钱包中确认」，在钱包里设置 GAS 并确认交易。ETH 转账金额固定为 0，支出为钱包最终显示的 GAS。
6. 页面区分已提交、出块待确认、确认通过、回滚和核对异常。达到 2 次确认后核对交易内容和 FeeUpdated 事件，再检查对应区块的缓存值。若 RPC 不支持历史缓存查询，则显示「交易已确认，缓存待核对」，允许继续更新；不会继续把成功交易当作待出块。可点击「检查状态」重试缓存核对。

仅连接钱包不会提交交易。切换账户、切换网络、预览超过 2 分钟或其他人已经刷新缓存时，需要重新预览。网页不接收私钥、助记词或 Tornado Note，也不请求代币授权。已知交易哈希和公开地址只保存在本浏览器，用于刷新页面后恢复跟踪。

## 本地运行

需要 Node.js 20+：

```sh
npm ci
npm run build
npm run dev
```

在安装钱包扩展的浏览器中打开 `http://127.0.0.1:4173/`。`PORT` 可指定其他本地端口。页面和 ethers 脚本均从本地加载；只读查询使用公开主网 RPC。无需 CLI keeper 的 `.env` 或任何签名配置。

发布后的网页仅包含 `dist/` 中的静态文件。原 CLI keeper 和本网页相互独立，互不读取对方的钱包配置或账本。

## GitHub Pages

推送到 `main` 后，`.github/workflows/pages.yml` 会安装固定依赖、运行单元测试、构建静态文件，并部署到 GitHub Pages。仓库 Pages 的部署来源应设置为 **GitHub Actions**。

访问地址：`https://torngood.github.io/torn-eth-price/`。网页仅提供钱包交互，部署过程不需要私钥、钱包凭据或 Tornado Note。

## 实现与验证范围

- 固定目标地址和调用方法；核对 chain ID、EIP-1967 实现槽、运行时代码哈希、TORN 和注册表地址。
- 交易前重新读取缓存，模拟执行并估算 GAS；签名交给用户的钱包，网页不代签。
- 交易执行时的合约 TWAP 可能与预览区块不同。展示的是协议扣费，不是用户为本次刷新额外支付的 TORN。
- 参考 WETH/TORN 价格由 ETH 实例的合约计算费用推算，包含整数取整；不是 DEX 瞬时成交价。
- 已提交而未确认的已知交易会暂停新的网页更新，减少重复花费。回执核对使用独立的 RPC 连接并支持备用节点，刷新池子数据不会关闭正在查询回执的连接。网络暂时无法读到回执时保留跟踪，不当作成功；历史缓存读取失败则与已确认的链上执行分开显示。原交易 nonce 已被另一笔确认的交易消耗时自动解除等待；旧记录 nonce 不可知时，钱包确认取消后可手动解除网页等待，仍保留并检查原交易回执。
- 这是供核对过的已部署版本使用的工具；实现地址或代码哈希变化时停止更新，需重新核对。

```sh
npm test
npm run test:browser
```

浏览器集成测试需要本机 Chrome 和 Foundry Anvil，可通过 `CHROME_BIN`、`ANVIL_BIN`、`FORK_RPC_URL` 指定。使用独立的无扩展 Chrome 测试配置，把浏览器的全部 RPC 请求转发到核实为 Anvil 的本地分叉，钱包也是本地测试实现；不操作用户的真实钱包、不向主网发交易。测试覆盖桌面/手机布局、筛选、连接取消、网络与账户变化、交易取消、钱包提交、本地链上确认及记录恢复。

`test-output/browser-report.json` 和同目录截图由测试生成，不会随生产静态文件发布。

## 固定依赖与来源

`ethers@6.18.0`，生产脚本本地打包；`playwright-core@1.66.1` 仅用于开发测试。合约读取逻辑来自同目录相邻项目 `fee-manager-keeper` 的已核对版本，并以可独立运行的浏览器模块保存在 `src/shared/`。

- [用户指定的 FeeManager](https://etherscan.io/address/0x5f6c97c6ad7bdd0ae7e0dd4ca33a4ed3fdabd4d7#code)
- [已验证实现源码](https://sourcify.dev/server/v2/contract/1/0xf4b067dd14e95bab89be928c07cb22e3c94e0daa?fields=all)
- [EIP-6963](https://eips.ethereum.org/EIPS/eip-6963)
- [EIP-1193](https://eips.ethereum.org/EIPS/eip-1193)
