import { describe, expect, it } from 'vitest'
import { fingerprint, hasPlaceholder, maskText, severity } from '../../../../shared/metrics'

describe('maskText', () => {
  it.each([
    ['mail me at taro.yamada+a@example.co.jp', 'taro.yamada', 'EMAIL'],
    ['call +65 9123 4567 please', '9123', 'PHONE'],
    ['電話は090-1234-5678です', '1234', 'PHONE'],
    ['pay here https://paypal.me/shop/100', 'paypal', 'PAYMENT'],
    ['card 4111 1111 1111 1111 ok', '4111', 'PAYMENT'],
    ['tracking EJ123456789JP', '123456789', 'TRACKING'],
    ['tracking 123456789012', '123456789012', 'TRACKING'],
    ['see https://example.com/u/abc', 'example.com', 'URL'],
    ['〒810-0001 に送って', '810-0001', 'ADDRESS'],
    ['ship to 12 Orchard Road please', 'Orchard', 'ADDRESS'],
    ['福岡市中央区天神1-2-3です', '天神', 'ADDRESS'],
  ])('%s', (input, secret, kind) => {
    const out = maskText(input)
    expect(out).not.toContain(secret)
    expect(out).toContain(`⟦${kind}_1⟧`)
  })

  it('顧客名を消す (全体と部分)', () => {
    const out = maskText('Hi John, this is for John Smith. smith!', 'John Smith')
    expect(out).not.toMatch(/john|smith/i)
  })

  it('価格・数量・日付は残す', () => {
    const text = 'OP-13 x3 is ¥12,000 (10000 - 20000). Ships 2026-12-27, $85.50'
    expect(maskText(text)).toBe(text)
  })
})

describe('severity', () => {
  const draft = fingerprint('It is $85. In stock!')
  it.each([
    ['It  is $85. In stock!', 0],
    ['it is $85 in stock', 1],
    ['It costs $85 and we have it.', 2],
    ['It is $95. In stock!', 3],
    ['It is ¥85. In stock!', 3],
    ['It is $85.00. In stock!', 1],
  ])('%s → %i', (sent, expected) => {
    expect(severity(draft, sent)).toBe(expected)
  })

  it.each([
    ['A is $10, B is $20', 'A is $20, B is $10', 3],
    ['1000円です', '¥1000です', 1],
    ['¥1000円です', '1000円です', 1],
    ['JPY 1000円です', '¥1000です', 1],
    // USD などの前後は区別する (definition.md §1)
    ['It is USD 1000', 'It is 1000 USD', 3],
    ['¥1,000です', 'JPY 1000です', 1],
    ['It is 10 dollars', 'It is 10.0 dollars', 1],
    ['It is 100 dollars', 'It is 10 dollars', 3],
    ['It is $10.', 'It is USD 10.', 3],
    ['1000円です', '1000ドルです', 3],
    ['see https://example.com/v1.0', 'see https://example.com/v1', 3],
  ])('%s → %s は %i', (before, after, expected) => {
    expect(severity(fingerprint(before), after)).toBe(expected)
  })
})

describe('hasPlaceholder', () => {
  it('残ったプレースホルダーを検出する', () => {
    expect(hasPlaceholder('hello ⟦NAME_1⟧')).toBe(true)
    expect(hasPlaceholder('hello [1]')).toBe(false)
  })
})
