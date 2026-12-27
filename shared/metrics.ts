// P0 計測 (#113 / #116) の共通処理。app と ai-worker の両方から読み込むサーバー専用モジュール。
// 定義: specs/011-p0-metrics/definition.md
import { createHash } from 'node:crypto'

export const MASKING_VERSION = 'm1'
const PROMPT_REVISION = 'p1'

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function promptVersion(...fixedPrompts: string[]): string {
  return `${PROMPT_REVISION}-${sha256(fixedPrompts.join('\n')).slice(0, 6)}`
}

const PLACEHOLDER = /⟦[A-Z]+_\d+⟧/

/** 復元されないままのプレースホルダーが残っているか。 */
export function hasPlaceholder(text: string): boolean {
  return PLACEHOLDER.test(text)
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 一方向マスキング。価格と数量は残す。正規表現なので、住所や本人以外の氏名は漏れうる。
 * 適用順に意味がある (URL → メール → 番号類)。
 */
export function maskText(text: string, customerName?: string | null): string {
  const seen = new Map<string, string>()
  const counts: Record<string, number> = {}
  const token = (kind: string, value: string): string => {
    const key = `${kind}:${value}`
    let t = seen.get(key)
    if (!t) {
      counts[kind] = (counts[kind] ?? 0) + 1
      t = `⟦${kind}_${counts[kind]}⟧`
      seen.set(key, t)
    }
    return t
  }
  const replace = (s: string, re: RegExp, kind: string) => s.replace(re, (v) => token(kind, v))

  let out = text.normalize('NFKC')
  out = out.replace(/\b(?:https?:\/\/|www\.)[^\s<>"'、。）)]+/gi, (url) =>
    token(/paypal|stripe|wise\.com|checkout|invoice|[./-]pay/i.test(url) ? 'PAYMENT' : 'URL', url),
  )
  out = replace(out, /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, 'EMAIL')
  out = replace(out, /\b(?:paypal\.me|buy\.stripe\.com)\/\S+/gi, 'PAYMENT')
  out = replace(out, /\b(?:\d[ -]?){13,19}\b(?<![ -])/g, 'PAYMENT')
  // 追跡番号: 国際郵便 (EJ123456789JP)、UPS (1Z...)、10 桁以上の連続数字 (0 始まりは電話)
  out = replace(out, /\b[A-Z]{2}\d{9}[A-Z]{2}\b|\b1Z[0-9A-Z]{16}\b/gi, 'TRACKING')
  out = replace(out, /(?<![\d+])[1-9]\d{9,}(?!\d)/g, 'TRACKING')
  // 電話番号: + か 0 で始まるものに限る (価格帯を巻き込まないため)
  out = replace(out, /(?<![\w,.])(?:\+\d|\(?0)\d{0,3}\)?(?:[ .-]?\(?\d{2,4}\)?){2,4}(?![\w,])/g, 'PHONE')
  out = replace(out, /〒\s*\d{3}-?\d{4}|(?<![\d-])\d{3}-\d{4}(?![\d-])/g, 'ADDRESS')
  out = replace(
    out,
    /\b\d{1,5}\s+(?:[A-Z][\w'-]*\s+){1,4}(?:Street|St|Road|Rd|Avenue|Ave|Drive|Dr|Lane|Ln|Boulevard|Blvd)\b\.?/g,
    'ADDRESS',
  )
  out = replace(out, /[\p{Script=Han}]{2,4}[都道府県市区町村][^\s、。]*\d+[-丁番]\d*[^\s、。]*/gu, 'ADDRESS')

  const nameParts = (customerName ?? '')
    .normalize('NFKC')
    .split(/\s+/)
    .concat((customerName ?? '').normalize('NFKC').trim())
    .filter((p) => p.length >= 2)
    .sort((a, b) => b.length - a.length)
  for (const part of nameParts) {
    const boundary = /^[\x20-\x7e]+$/.test(part)
    const re = new RegExp(
      boundary ? `\\b${escapeRegExp(part)}\\b` : escapeRegExp(part),
      'gi',
    )
    out = out.replace(re, () => token('NAME', 'customer'))
  }
  return out
}

export interface Fingerprint {
  norm: string
  loose: string
  facts: string
}

// 同じ金額・数値の書き方の違いをそろえる。円は「¥1000」「1000円」「JPY 1000」を同じに、
// 数値は末尾の 0 (10.0) を落とす。「$」はどの通貨か決められないのでそのまま。URL は変えない。
const AMOUNT =
  /(https?:\/\/\S+)|(?:¥|\bJPY)\s*(\d+(?:\.\d+)?)(?:\s*(?:円|JPY\b))?|(\d+(?:\.\d+)?)(?:\s*(円|JPY\b))?/gi

function canonical(text: string): string {
  const trimZeros = (n: string) => (n.includes('.') ? n.replace(/\.?0+$/, '') : n)
  return text
    .replace(/(?<=\d),(?=\d{3})/g, '')
    .replace(AMOUNT, (_, url?: string, prefixed?: string, plain?: string, suffix?: string) => {
      if (url) return url
      if (prefixed) return ` JPY:${trimZeros(prefixed)} `
      return suffix ? ` JPY:${trimZeros(plain!)} ` : trimZeros(plain!)
    })
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 比較用の指紋。原文を保存せずに重大度を判定するためのハッシュで、判定後は消す。
 */
export function fingerprint(text: string): Fingerprint {
  const norm = text.normalize('NFKC').replace(/\s+/g, ' ').trim()
  const same = canonical(norm)
  const loose = same.toLowerCase().replace(/[\p{P}\p{S}\s]/gu, '')
  const facts = same.match(
    /https?:\/\/\S+|JPY:\d+(?:\.\d+)?|\d+(?:\.\d+)?|[$¥€£]|\b(?:USD|JPY|SGD|EUR|GBP|HKD|TWD)\b/gi,
  )
  return {
    norm: sha256(norm),
    loose: sha256(loose),
    // 並び順も比べる (価格の付け替えを事実修正にするため)
    facts: sha256(JSON.stringify((facts ?? []).map((f) => f.toUpperCase()))),
  }
}

/** 0: 修正なし / 1: 表記 / 2: 言い回し / 3: 事実 */
export function severity(draft: Fingerprint, sent: string): 0 | 1 | 2 | 3 {
  const s = fingerprint(sent)
  if (s.norm === draft.norm) return 0
  if (s.facts !== draft.facts) return 3
  return s.loose === draft.loose ? 1 : 2
}
