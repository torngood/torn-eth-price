import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
fs.mkdirSync(path.join(dist, 'assets'), { recursive: true })
for (const item of fs.readdirSync(path.join(root, 'src'))) {
  if (item === 'shared') fs.cpSync(path.join(root, 'src/shared'), path.join(dist, 'shared'), { recursive: true })
  else if (fs.statSync(path.join(root, 'src', item)).isFile()) fs.copyFileSync(path.join(root, 'src', item), path.join(dist, item))
}
fs.copyFileSync(path.join(root, 'node_modules/ethers/dist/ethers.umd.min.js'), path.join(dist, 'assets/ethers.umd.min.js'))
console.log('Built static wallet app in dist/')
