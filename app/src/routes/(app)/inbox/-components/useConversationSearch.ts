import { useEffect, useState, type RefObject } from 'react'
import { listConversationsFn, type ConversationSummary } from '../-lib/list-conversations.fn'

const DEBOUNCE_MS = 300

// 会話を開くと一覧は作り直されるので、入力した語と結果は画面の外に置く。
// 顧客の情報なので、ログアウト時とログイン画面を開いたときに消す
type Found = { q: string; list: ConversationSummary[] }
let lastQuery = ''
let lastFound: Found | null = null
export function resetSearch() {
  lastQuery = ''
  lastFound = null
}

// 狭い画面の会話画面では、一覧は CSS で非表示になる
export function isHidden(el: Element | null) {
  return el !== null && getComputedStyle(el).display === 'none'
}

// #87: 受信箱の検索。語がある間は、サーバーで探した結果を一覧にする
export function useConversationSearch(
  conversations: ConversationSummary[],
  listRef: RefObject<HTMLElement | null>,
) {
  const [query, setQueryState] = useState(lastQuery)
  const [found, setFound] = useState<Found | null>(lastFound)
  const [failedFor, setFailedFor] = useState('')
  const q = query.trim()

  // 一覧が読み込み直されたら、結果も取り直す
  useEffect(() => {
    if (!q) return
    let stale = false
    const timer = setTimeout(() => {
      // 見えない一覧のためには検索しない。見えるようになれば、次の読み込み直しで取る
      if (isHidden(listRef.current)) return
      Promise.resolve(listConversationsFn({ data: { q } })).then(
        (result) => {
          if (stale) return
          lastFound = { q, list: result.conversations }
          setFound(lastFound)
          setFailedFor('')
        },
        () => {
          if (!stale) setFailedFor(q)
        },
      )
    }, DEBOUNCE_MS)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [q, conversations, listRef])

  const setQuery = (value: string) => {
    lastQuery = value
    setQueryState(value)
  }
  const results = q && found?.q === q ? found.list : null
  return { query, setQuery, q, results, failed: q !== '' && failedFor === q }
}
