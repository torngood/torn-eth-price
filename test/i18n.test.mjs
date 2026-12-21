import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { english, getLanguage, setLanguage, t, translateMessage } from '../src/i18n.mjs'

test('switching language formats counts without changing values', () => {
  setLanguage('en')
  assert.equal(t('刷新 {count} 个池子', { count: 1 }), 'Refresh 1 pool')
  assert.equal(t('刷新 {count} 个池子', { count: 8 }), 'Refresh 8 pools')
  assert.equal(t('约 {amount} ETH', { amount: '0.00012345' }), 'About 0.00012345 ETH')
  setLanguage('zh')
  assert.equal(getLanguage(), 'zh')
  assert.equal(t('刷新 {count} 个池子', { count: 8 }), '刷新 8 个池子')
})

test('saved cancellation messages translate in both directions', () => {
  const message = '已手动解除网页等待；仍会检查原交易回执，不代表链上取消已确认。'
  setLanguage('en')
  const translated = translateMessage(message)
  assert.match(translated, /does not confirm an on-chain cancellation/)
  setLanguage('zh')
  assert.equal(translateMessage(translated), message)
})

test('static labels and all Chinese translation keys have English entries with matching parameters', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8')
  for (const match of html.matchAll(/data-i18n(?:-(?:aria-label|title|content))?="([^"]*)"/g)) {
    assert(Object.hasOwn(english, match[1]), `Missing HTML translation: ${match[1]}`)
  }
  for (const file of ['app.mjs', 'wallet-actions.mjs']) {
    const code = fs.readFileSync(new URL('../src/' + file, import.meta.url), 'utf8')
    for (const match of code.matchAll(/\bt\('([^'\n]*[\u4e00-\u9fff][^'\n]*)'/g)) {
      assert(Object.hasOwn(english, match[1]), `Missing script translation: ${match[1]}`)
    }
  }
  for (const [source, translated] of Object.entries(english)) {
    const expected = [...source.matchAll(/\{(\w+)\}/g)].map(x => x[1]).sort()
    const actual = [...translated.matchAll(/\{(\w+)\}/g)].map(x => x[1]).filter(x => x !== 'pool').sort()
    assert.deepEqual(actual, expected, `Changed message parameters: ${source}`)
  }
})
