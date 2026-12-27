import { useEffect, useSyncExternalStore } from 'react'
import type { ALLOWED_IMAGE_TYPES } from '~/lib/media-constants'

// #86: 送信中と、送信結果をまだ受け取っていない返信。返信欄は会話を移ると消えるので、
// 画面の外に置く。戻ってきた返信欄は、送信中なら操作を止め、結果を受け取って反映する。
export type OutgoingReply = {
  conversationId: string
  customerName: string
  body: string
  // 押した時点の下書きの本文 (読み込み直す前の古い下書きを見分ける)
  draftBody: string
  // 押した時点の最後の受信
  inboundId: string | null
  attachment: {
    file: File
    contentType: (typeof ALLOWED_IMAGE_TYPES)[number]
    s3Key: string
  } | null
}

export type SendOutcome =
  | { status: 'sent' }
  // partial: テキストは送れて画像が失敗。text_failed: 画像は送れてテキストが失敗
  | { status: 'failed' | 'partial' | 'text_failed'; message: string }

export type OutboxEntry = OutgoingReply & { noticeDismissed?: boolean } & (
    | { status: 'sending' }
    | SendOutcome
  )

type State = {
  entries: Record<string, OutboxEntry>
  // 返信欄を表示中の会話
  watchers: Record<string, number>
}

const EMPTY: State = { entries: {}, watchers: {} }
let state = EMPTY
const listeners = new Set<() => void>()

// 送信の完了前にタブを閉じると、中断されることがある
function warnBeforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault()
  e.returnValue = ''
}

function update(next: State) {
  state = next
  const sending = Object.values(state.entries).some((entry) => entry.status === 'sending')
  if (sending) window.addEventListener('beforeunload', warnBeforeUnload)
  else window.removeEventListener('beforeunload', warnBeforeUnload)
  for (const listener of listeners) listener()
}

function setEntry(conversationId: string, entry: OutboxEntry | undefined) {
  const entries = { ...state.entries }
  if (entry) entries[conversationId] = entry
  else delete entries[conversationId]
  update({ ...state, entries })
}

export function getEntry(conversationId: string): OutboxEntry | undefined {
  return state.entries[conversationId]
}

export function beginSend(reply: OutgoingReply) {
  setEntry(reply.conversationId, { ...reply, status: 'sending' })
}

// 成功の記録は、戻った返信欄が古い下書きを消すためのもの。読み込み済みの画面の
// データが残る間 (ルーターの既定は 5 分) より長く持てばよい。失敗の記録は、本文と
// 画像を戻せるように、返信欄が受け取るかログアウトするまで残す
const SENT_TTL_MS = 30 * 60_000

export function finishSend(conversationId: string, outcome: SendOutcome) {
  const entry = getEntry(conversationId)
  if (!entry) return
  const finished = { ...entry, ...outcome }
  setEntry(conversationId, finished)
  if (outcome.status !== 'sent') return
  setTimeout(() => {
    if (getEntry(conversationId) === finished) setEntry(conversationId, undefined)
  }, SENT_TTL_MS)
}

// 送信が終わっていれば、結果を取り出して消す
export function takeOutcome(conversationId: string) {
  const entry = getEntry(conversationId)
  if (!entry || entry.status === 'sending') return undefined
  setEntry(conversationId, undefined)
  return entry
}

export function dismissNotice(conversationId: string) {
  const entry = getEntry(conversationId)
  if (entry) setEntry(conversationId, { ...entry, noticeDismissed: true })
}

// 猶予を待っている送信。返信欄が登録する
type QueuedSend = { flush: () => void; isQueued: () => boolean }
const queuedSends = new Set<QueuedSend>()

export function registerQueuedSend(send: QueuedSend) {
  queuedSends.add(send)
  return () => {
    queuedSends.delete(send)
  }
}

export function hasQueuedSend() {
  return [...queuedSends].some((send) => send.isQueued())
}

// ログアウトを押した時点から、返信の結果を追う。認証が切れてから送って失敗し、次の利用者の
// 画面に通知が出ないように、待っている送信を送り切る。送れなかったときは呼んだ側に知らせる
export function trackSends() {
  let failed = false
  let onChange = () => {}
  const waiting = new Set<string>()
  // 返信欄が結果を取り出す前 (記録された直後) に見る
  const check = () => {
    for (const [id, entry] of Object.entries(state.entries)) {
      if (entry.status === 'sending') waiting.add(id)
    }
    for (const id of waiting) {
      const status = getEntry(id)?.status
      if (status === 'sending') continue
      waiting.delete(id)
      if (status !== undefined && status !== 'sent') failed = true
    }
    onChange()
  }
  const stop = subscribe(check)
  check()

  const settle = (timeoutMs = 25_000) => {
    for (const send of queuedSends) send.flush()
    return new Promise<'sent' | 'failed' | 'timeout'>((resolve) => {
      const finish = (result: 'sent' | 'failed' | 'timeout') => {
        clearTimeout(timer)
        onChange = () => {}
        stop()
        resolve(result)
      }
      const timer = setTimeout(() => finish(failed ? 'failed' : 'timeout'), timeoutMs)
      onChange = () => {
        if (waiting.size === 0) finish(failed ? 'failed' : 'sent')
      }
      onChange()
    })
  }

  return { settle, stop }
}

export function resetOutbox() {
  // 表示中の返信欄の数は残す (この後で返信欄が消えるときに減る)
  update({ ...EMPTY, watchers: state.watchers })
}

function watch(conversationId: string, delta: number) {
  const count = (state.watchers[conversationId] ?? 0) + delta
  update({ ...state, watchers: { ...state.watchers, [conversationId]: count } })
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function useOutbox() {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => EMPTY,
  )
}

// 返信欄が、自分の会話の送信状況を見る
export function useOutboxEntry(conversationId: string) {
  useEffect(() => {
    watch(conversationId, 1)
    return () => watch(conversationId, -1)
  }, [conversationId])
  return useOutbox().entries[conversationId]
}

// 返信欄を表示していない会話の、送信の失敗
export function useUnwatchedFailures() {
  const { entries, watchers } = useOutbox()
  return Object.values(entries).flatMap((entry) =>
    entry.status !== 'sending' &&
    entry.status !== 'sent' &&
    !entry.noticeDismissed &&
    !watchers[entry.conversationId]
      ? [entry]
      : [],
  )
}
