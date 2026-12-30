'use client'

import { useState, useCallback, useEffect, useRef } from 'react'
import { useRouter } from '@tanstack/react-router'
import { sendReplyFn } from '../-lib/send-reply.fn'
import { createUploadUrlFn } from '../-lib/create-upload-url.fn'
import { dismissDraftFn } from '../-lib/dismiss-draft.fn'
import { regenerateDraftFn } from '../-lib/regenerate-draft.fn'
import { saveDraftBodyFn } from '../-lib/save-draft-body.fn'
import { markDraftPresentedFn, rateDraftFn } from '../-lib/draft-metric.fn'
import { DraftBanner } from './DraftBanner'
import { ConfirmDialog } from '~/components/ui/confirm-dialog'
import { RegeneratePanel } from './RegeneratePanel'
import { isNewerDraft, type ServerDraft } from './server-draft'
import { useUndoableSend } from './useUndoableSend'
import {
  beginSend,
  finishSend,
  getEntry,
  registerQueuedSend,
  takeOutcome,
  useOutboxEntry,
  type OutgoingReply,
  type SendOutcome,
} from '~/routes/(app)/-components/outbox'
import { AutoSaveBadge } from '~/routes/(app)/-components/AutoSaveBadge'
import { useAutoSave } from '~/routes/(app)/-components/useAutoSave'
import type { ConversationDetail } from '../-lib/get-conversation.fn'
import { SparkleIcon, SendIcon, XIcon, ImageIcon, ThumbUpIcon, ThumbDownIcon, AlertTriIcon } from '~/components/ui/icons'
import { ALLOWED_IMAGE_TYPES, MAX_ATTACHMENT_BYTES, isAllowedImageType } from '~/lib/media-constants'
import { m } from '~/paraglide/messages'
import { customerDisplayName } from '~/lib/customer-name'
import { buildTranslateUrl } from '~/lib/translate-url'

type Props = {
  conversationId: string
  conversation: ConversationDetail['conversation']
  latestDraft: ConversationDetail['latest_draft']
  latestInboundMessageId: string | null
  mediaUploadEnabled: boolean
}

// 010: 添付の状態機械。idle → picked (client 検証済み) → uploading → ready。
type UploadState = 'idle' | 'picked' | 'uploading' | 'ready'
type Attachment = {
  file: File
  previewUrl: string
  contentType: (typeof ALLOWED_IMAGE_TYPES)[number]
  s3Key: string | null // ready のときのみ非 null
}

export function ReplyForm({
  conversationId,
  conversation,
  latestDraft,
  latestInboundMessageId,
  mediaUploadEnabled,
}: Props) {
  const router = useRouter()
  // #86: 送信の取り消し猶予と、送信中の返信
  const undoable = useUndoableSend()
  const outgoing = useOutboxEntry(conversationId)
  // #135: 破棄の結果を待つ間
  const [discarding, setDiscarding] = useState(false)
  // #135: 確認を自動で閉じた理由を伝える
  const [notice, setNotice] = useState('')
  const queued = undoable.secondsLeft !== null
  const sending = outgoing?.status === 'sending'
  const busy = sending || queued || discarding
  const { isQueued, flush: flushQueued } = undoable
  useEffect(() => registerQueuedSend({ flush: flushQueued, isQueued }), [flushQueued, isQueued])
  const sendPending = useCallback(
    () => isQueued() || getEntry(conversationId)?.status === 'sending',
    [conversationId, isQueued],
  )
  const [body, setBody] = useState(() => {
    // 送信中の会話に戻ったときは、送っている内容を見せる
    const entry = getEntry(conversationId)
    if (entry?.status === 'sending') return entry.body
    return latestDraft?.status === 'ready' ? (latestDraft.body ?? '') : ''
  })
  const [draftStatus, setDraftStatus] = useState(latestDraft?.status ?? null)
  // #86: 入力欄の内容を残すために、まだ反映していない下書き。ある間は自動保存しない
  // (サーバーの新しい下書きを、入力欄の内容で上書きしない)
  const [heldDraft, setHeldDraft] = useState<ServerDraft | null>(() => {
    // 送信中の会話に戻ったとき、送っている内容とは別の下書きがあれば、失敗した後に選べるようにする
    const entry = getEntry(conversationId)
    const unseen =
      entry?.status === 'sending' &&
      latestDraft?.status === 'ready' &&
      latestDraft.body !== entry.body &&
      latestDraft.body !== entry.draftBody
    return unseen ? latestDraft : null
  })
  const [newMessageNotice, setNewMessageNotice] = useState(false)
  // 下書きがない (または生成に失敗した) 状態で入れた内容は、自動保存できない
  const [appliedLocally, setAppliedLocally] = useState(false)
  // 入力欄の内容を残している間は true。この間の下書きは、反映せず保持する
  const keepTextRef = useRef(heldDraft !== null)
  // #140: 入力欄の内容がもとにしている下書き。自動保存は、この版にだけ書く
  const initialBase =
    latestDraft?.status === 'ready' && heldDraft === null ? latestDraft : null
  const baseRef = useRef<ServerDraft | null>(initialBase)
  // #141: 版のない下書きは自動保存できない。そのことを画面で分かるようにする
  const [baseVersionless, setBaseVersionless] = useState(
    initialBase !== null && (!initialBase.draftId || !initialBase.version),
  )
  const setBase = useCallback((draft: ServerDraft | null) => {
    baseRef.current = draft
    setBaseVersionless(draft !== null && (!draft.draftId || !draft.version))
  }, [])
  const [error, setError] = useState<string | null>(null)
  // 010: 添付 (画像) 状態
  const [attachment, setAttachment] = useState<Attachment | null>(null)
  const [uploadState, setUploadState] = useState<UploadState>('idle')
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [feedback, setFeedback] = useState<'up' | 'down' | null>(null)
  // 005: one-off regenerate state.
  const [instruction, setInstruction] = useState('')
  const [isRegenerating, setIsRegenerating] = useState(false)
  // Mirror of isRegenerating readable inside DraftBanner's onError callback
  // (which has stable deps and would otherwise close over a stale value). Lets
  // us tell an operator-initiated regenerate timeout from an auto-batch one.
  const isRegeneratingRef = useRef(false)
  // Snapshot of the body at the moment regenerate was triggered. Used to detect
  // success vs. failure by comparing the eventual `ready` body — though the
  // primary failure signal is the `error` column returned by getDraftStatusFn.
  const regenStartBodyRef = useRef<string>('')
  const bodyRef = useRef(body)
  // #116: 入力欄に入っている下書きの版。送信・破棄の計測に使う。
  const metricIdRef = useRef<string | null>(null)
  // #123: 👍👎 は入力欄に入った版にだけ付ける。表示の出し分け用に state でも持つ。
  const [presentedMetricId, setPresentedMetricId] = useState<string | null>(null)
  const clearPresented = useCallback(() => {
    metricIdRef.current = null
    setPresentedMetricId(null)
  }, [])
  const presentDraft = useCallback(
    (metricId: string | null | undefined) => {
      // 版が替わったら、前の版に付けた評価の表示は引き継がない
      if (metricIdRef.current !== (metricId ?? null)) setFeedback(null)
      metricIdRef.current = metricId ?? null
      setPresentedMetricId(metricId ?? null)
      if (!metricId) return
      // 計測の失敗は画面に影響させない
      void Promise.resolve(
        markDraftPresentedFn({ data: { conversationId, draftMetricId: metricId } }),
      ).catch(() => {})
    },
    [conversationId],
  )
  const draftStatusRef = useRef(draftStatus)

  // #83: persist edits to the active ready draft so a reload restores them.
  // save returns saved:false when the server has no ready draft to write to
  // (dismissed/regenerated elsewhere) → the hook clears the badge instead of
  // claiming 保存済み. Guarded by draftStatusRef so a retry while the draft is no
  // longer ready is a no-op rather than a bogus write.
  const {
    state: saveState,
    schedule: scheduleSave,
    flush: flushSave,
    reset: resetSave,
  } = useAutoSave({
    save: async () => {
      // 版が分からない下書きには書かない (#140)
      const { draftId, version, metricId } = baseRef.current ?? {}
      if (draftStatusRef.current !== 'ready' || !draftId || !version) return false
      const result = await saveDraftBodyFn({
        data: {
          conversationId,
          body: bodyRef.current,
          expected: { draftId, version, ...(metricId ? { metricId } : {}) },
        },
      })
      return result.saved
    },
    debounceMs: 600,
  })
  // Tracks the inbound message id whose draft we've already filled into the
  // textarea, so polling re-fetches don't repeatedly overwrite or re-show it
  // (especially after the user sends a reply).
  const filledForInboundIdRef = useRef<string | null>(
    latestDraft?.status === 'ready' ? latestInboundMessageId : null,
  )

  useEffect(() => {
    bodyRef.current = body
  }, [body])

  // #116: 初期表示で下書きが入っている場合
  useEffect(() => {
    const entry = getEntry(conversationId)
    // 送信中・送信済みの返信がある間の下書きは、読み込み直す前の古いもの
    const stale = entry?.status === 'sending' || entry?.status === 'sent'
    if (latestDraft?.status === 'ready' && latestDraft.body && !stale) {
      presentDraft(latestDraft.metricId)
    }
    // 初回のみ。以降の差し替えは下の同期処理と handleDraftReady が扱う。
  }, [])

  useEffect(() => {
    draftStatusRef.current = draftStatus
  }, [draftStatus])

  // #85: タイムアウトを伝えた下書き。サーバー側に変化があれば、その表示は消す。
  const timedOutRef = useRef(false)
  // #85: 再生成を始めた時点で、残す本文のある下書きがあったか
  const regenHadDraftRef = useRef(false)
  // #134 / #135: 後から届く版を待っている状態 (タイムアウトの後と、破棄しなかった後)。
  // 入力欄が body のままなら置き換え、編集されていれば保持する
  const awaitedRef = useRef<{ body: string; draft: ServerDraft | null; timedOut: boolean } | null>(
    null,
  )
  const latestDraftRef = useRef(latestDraft)
  useEffect(() => {
    latestDraftRef.current = latestDraft
  })

  // 届いた下書きを入力欄に反映する。編集されているか、送信を待っている間は、置き換えずに
  // 選べるように保持する
  const offerDraft = (draft: ServerDraft, replaceable: string) => {
    setDraftStatus('ready')
    if (draft.body === bodyRef.current) {
      setBase(draft)
      presentDraft(draft.metricId)
      return
    }
    resetSave()
    if (bodyRef.current === replaceable && !sendPending()) {
      setBase(draft)
      keepTextRef.current = false
      setHeldDraft(null)
      setBody(draft.body)
      presentDraft(draft.metricId)
      setInstruction('')
    } else {
      keepTextRef.current = true
      setHeldDraft(draft)
    }
  }

  // Sync latestDraft prop into local state when polling fetches a new value.
  // #85: サーバーの値が変わったときだけ同期する。画面内の状態の変化 (再試行、
  // タイムアウト、生成失敗) で走らせると、読み込み直す前の古い値に巻き戻る。
  useEffect(() => {
    if (timedOutRef.current) {
      timedOutRef.current = false
      setError(null)
    }
    if (!latestDraft) {
      // 待っていた版は届かない。後の別の下書きに、古い基準を使わない (#140)
      awaitedRef.current = null
      setDraftStatus(null)
      // 保持している下書きは、サーバーから消えても選べるように残す
      if (!keepTextRef.current) setHeldDraft(null)
      // No active draft to save to — any leftover badge is moot (#84).
      resetSave()
      return
    }
    if (latestDraft.status !== 'ready') {
      if (latestDraft.status === 'failed') awaitedRef.current = null
      setDraftStatus(latestDraft.status)
      if (!keepTextRef.current) setHeldDraft(null)
      // Draft left 'ready' (pending/failed) — the autosave target is gone, so
      // drop the badge instead of leaving a stale/dead one behind (#84).
      resetSave()
      return
    }
    // 失敗を表示した後に本文が届くことがある (#85)。生成失敗の表示だけを消す
    if (!latestDraft.error) {
      setError((current) => (current === m.reply_draft_generate_failed() ? null : current))
    }
    // 送信する内容や、残している内容を、届いた下書きで置き換えない。保持する下書きは最新にする
    const keep =
      keepTextRef.current ||
      (latestInboundMessageId !== filledForInboundIdRef.current && sendPending())
    if (keep) {
      awaitedRef.current = null
      const differs = latestDraft.body !== bodyRef.current
      keepTextRef.current = differs
      setHeldDraft(differs ? latestDraft : null)
      if (!differs) {
        setBase(latestDraft)
        presentDraft(latestDraft.metricId)
      }
      setDraftStatus('ready')
      resetSave()
      filledForInboundIdRef.current = latestInboundMessageId
      return
    }
    const awaited = awaitedRef.current
    if (awaited) {
      if (awaited.timedOut && latestDraft.error) {
        awaitedRef.current = null
        setBase(latestDraft)
        setError(m.reply_draft_regenerate_failed({ message: latestDraft.error }))
        setDraftStatus('ready')
      } else if (!awaited.draft || isNewerDraft(latestDraft, awaited.draft)) {
        awaitedRef.current = null
        offerDraft(latestDraft, awaited.body)
        filledForInboundIdRef.current = latestInboundMessageId
      }
      // 同じ版 (自動保存の反映など) なら、引き続き待つ
      return
    }
    const base = baseRef.current
    const replaced = base !== null && isNewerDraft(latestDraft, base)
    if (latestInboundMessageId === filledForInboundIdRef.current && !replaced) return
    setDraftStatus('ready')
    // もとにした版のままなら、入力中の内容と予約した保存はそのままにする
    if (replaced || base === null || !bodyRef.current.trim()) {
      // 空の入力欄と、手を加えていない下書きは置き換える。それ以外は選べるように保持する
      offerDraft(latestDraft, bodyRef.current.trim() ? (base?.body ?? '') : bodyRef.current)
      // A different draft is now active — drop any leftover save badge so it can't
      // assert "保存済み" over a draft it never applied to (#84 badge staleness).
      resetSave()
    }
    filledForInboundIdRef.current = latestInboundMessageId
  }, [
    latestDraft?.status,
    latestDraft?.body,
    latestDraft?.metricId,
    latestDraft?.draftId,
    latestDraft?.version,
    latestDraft?.error,
    latestInboundMessageId,
    resetSave,
    presentDraft,
    setBase,
  ])

  // #116: 👍👎 を下書きの版に保存する (#87)
  const handleFeedback = (value: 'up' | 'down') => {
    const next = feedback === value ? null : value
    setFeedback(next)
    const draftMetricId = metricIdRef.current
    if (!draftMetricId) return
    const rating = next === 'up' ? 1 : next === 'down' ? -1 : null
    void Promise.resolve(
      rateDraftFn({ data: { conversationId, draftMetricId, rating } }),
    ).catch(() => {})
  }

  const isWindowClosed = !conversation.within_24h_window
  const hoursRemaining = conversation.hours_remaining_in_window
  const showPolicyWarning =
    hoursRemaining !== null && hoursRemaining <= 6 && hoursRemaining > 0
  const hasDraft = draftStatus === 'ready'
  // #86: 破棄は確認してから。確認を出した時点の下書きを覚えておく
  const [discardTarget, setDiscardTarget] = useState<ConversationDetail['latest_draft'] | null>(null)
  const discardInboundIdRef = useRef<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const undoRef = useRef<HTMLButtonElement>(null)
  const refocusTextRef = useRef(false)
  // 猶予と送信が終わったら、消えた「取り消す」に代わって入力欄にフォーカスを戻す
  useEffect(() => {
    if (queued) {
      undoRef.current?.focus()
      refocusTextRef.current = true
    } else if (!sending && refocusTextRef.current) {
      refocusTextRef.current = false
      if (document.activeElement === document.body) textareaRef.current?.focus()
    }
  }, [queued, sending])
  // #135: 破棄できたら破棄ボタンが消えるので、入力欄にフォーカスを移す
  const focusAfterDiscardRef = useRef(false)
  useEffect(() => {
    if (discarding || !focusAfterDiscardRef.current) return
    focusAfterDiscardRef.current = false
    textareaRef.current?.focus()
  }, [discarding])
  // 010: 送信可否。テキストも添付も無いときだけ不可 (§7 の M-3 緩和)。
  const hasReadyAttachment = attachment?.s3Key != null && uploadState === 'ready'
  const showAttachButton = mediaUploadEnabled && !isWindowClosed
  const sendDisabled =
    isWindowClosed || busy || uploadState === 'uploading' || (!body.trim() && !hasReadyAttachment)

  // A generation that failed (auto-batch terminal failure or auto timeout).
  // Surfaces the error message + keeps the regenerate button available so the
  // operator can retry.
  // ただし、手元で入れた内容の上には再試行や破棄を出さない
  const hasFailed = draftStatus === 'failed' && !(appliedLocally && body.trim() !== '')
  // 下書きが入力欄と対応する状態に戻ったら、手元だけの内容という扱いをやめる
  useEffect(() => {
    if (draftStatus === 'ready' && heldDraft === null) setAppliedLocally(false)
  }, [draftStatus, heldDraft])
  // 確認中に下書きが別のものに替わったら閉じる (見ていない下書きを破棄しない)。
  // 自分の編集が自動保存されて本文が届いた場合は、同じ下書きとして扱う。
  const confirmOpen =
    discardTarget !== null &&
    heldDraft === null &&
    (hasDraft || hasFailed) &&
    discardInboundIdRef.current === latestInboundMessageId &&
    discardTarget.status === latestDraft?.status &&
    discardTarget.draftId === latestDraft.draftId &&
    discardTarget.version === latestDraft.version &&
    discardTarget.metricId === latestDraft.metricId &&
    (discardTarget.body === latestDraft.body || latestDraft.body === body)
  useEffect(() => {
    if (discardTarget === null || confirmOpen) return
    setDiscardTarget(null)
    setNotice(m.reply_discard_closed_notice())
    // 破棄ボタンも消えることがあるので、フォーカスは入力欄へ (#135)
    textareaRef.current?.focus()
  }, [discardTarget, confirmOpen])

  // Surface a server-side failed draft on load / poll refresh (the auto-batch
  // draft job hit a terminal error). Keyed on status so it does not clobber the
  // error the operator just cleared by clicking regenerate.
  useEffect(() => {
    if (latestDraft?.status === 'failed') {
      setError(m.reply_draft_generate_failed())
    }
  }, [latestDraft?.status])

  const handleDraftReady = useCallback((
    draftBody: string,
    metricId?: string,
    row?: { draftId: string; version: string },
  ) => {
    const ready: ServerDraft = {
      body: draftBody,
      status: 'ready',
      error: null,
      ...(metricId ? { metricId } : {}),
      ...row,
    }
    const awaited = awaitedRef.current
    awaitedRef.current = null
    const edited =
      awaited !== null && bodyRef.current !== awaited.body && bodyRef.current !== draftBody
    if (draftBody === bodyRef.current) {
      setBase(ready)
      keepTextRef.current = false
      setHeldDraft(null)
      presentDraft(metricId)
    } else if (sendPending() || keepTextRef.current || edited) {
      keepTextRef.current = true
      setHeldDraft(ready)
    } else {
      setBase(ready)
      setHeldDraft(null)
      setBody(draftBody)
      presentDraft(metricId)
    }
    setDraftStatus('ready')
    resetSave()
    // 005: regenerate success → clear instruction, re-enable button.
    setInstruction('')
    setIsRegenerating(false)
    isRegeneratingRef.current = false
    regenStartBodyRef.current = ''
  }, [resetSave, presentDraft, sendPending, setBase])

  // 005: handle regenerate failure / timeout from DraftBanner.
  const handleRegenerateError = useCallback(
    (reason: 'timeout' | 'generate_failed' | 'regenerate_failed', message?: string) => {
      const wasRegenerating = isRegeneratingRef.current
      setIsRegenerating(false)
      isRegeneratingRef.current = false
      if (reason === 'generate_failed') {
        setError(m.reply_draft_generate_failed())
        setDraftStatus('failed')
      } else if (reason === 'timeout') {
        timedOutRef.current = true
        // 再生成した版が遅れて届いたら反映する (#134)
        if (wasRegenerating) {
          awaitedRef.current = {
            body: regenStartBodyRef.current,
            draft: latestDraftRef.current,
            timedOut: true,
          }
        }
        if (wasRegenerating && regenHadDraftRef.current) {
          // 005: regen timeout keeps the previous body visible (worker leaves
          // status='ready' + body unchanged). Keep instruction so the operator
          // can retry without retyping.
          setError(m.reply_draft_regenerate_timeout())
          setDraftStatus('ready')
        } else {
          // 自動生成と、本文のない下書きの再試行: 失敗として再試行ボタンを出す。
          setError(m.reply_draft_generate_timeout())
          setDraftStatus('failed')
        }
      } else {
        setError(m.reply_draft_regenerate_failed({ message: message ?? '' }))
        setDraftStatus('ready')
      }
    },
    [],
  )

  const handleRegenerateClick = useCallback(async () => {
    if (isRegenerating) return
    // Cancel any armed/in-flight debounce save — once we regenerate, the server
    // flips the row to pending and a late save of the pre-regenerate text could
    // clobber the freshly generated draft (#84 cross-draft write).
    resetSave()
    regenStartBodyRef.current = bodyRef.current
    setHeldDraft(null)
    keepTextRef.current = false
    // #134: 本文が空の ready は、残す下書きがないものとして扱う
    regenHadDraftRef.current =
      draftStatusRef.current === 'ready' &&
      (bodyRef.current.trim() !== '' || (latestDraftRef.current?.body ?? '').trim() !== '')
    awaitedRef.current = null
    setIsRegenerating(true)
    isRegeneratingRef.current = true
    timedOutRef.current = false
    setError(null)
    try {
      const result = await regenerateDraftFn({
        data: {
          conversationId,
          instruction: instruction.trim() ? instruction.trim() : undefined,
        },
      })
      if (result.ok) {
        // Server flipped row to pending → poll via DraftBanner.
        setDraftStatus('pending')
      } else {
        setIsRegenerating(false)
        isRegeneratingRef.current = false
        if (result.error === 'enqueue_failed') {
          setError(m.reply_draft_regenerate_enqueue_failed())
        } else {
          // no_active_draft — the draft was resolved (sent/dismissed) between
          // load and click. Fail soft.
          setError(m.reply_error_generic())
        }
      }
    } catch {
      setIsRegenerating(false)
      isRegeneratingRef.current = false
      setError(m.reply_draft_regenerate_enqueue_failed())
    }
  }, [conversationId, instruction, isRegenerating, resetSave])

  const handleBodyChange = (val: string) => {
    setBody(val)
    setNewMessageNotice(false)
    if (heldDraft) return
    // Nothing to persist without an active draft — the badge only renders inside
    // the ready-draft header anyway.
    if (draftStatusRef.current !== 'ready') return
    scheduleSave()
  }

  // 010: 進行中アップロードの識別子。取り消し/差し替えでインクリメントして
  // in-flight のアップロードを無効化する (完了後の setAttachment 復活を防ぐ)。
  const uploadSeqRef = useRef(0)

  // 010: 添付をクリアしてプレビュー URL を revoke する。アップロード中でも呼べる —
  // uploadSeq を進めることで in-flight の完了ハンドラが状態を書き戻さなくなる。
  const clearAttachment = useCallback(() => {
    uploadSeqRef.current += 1
    setAttachment((prev) => {
      if (prev) URL.revokeObjectURL(prev.previewUrl)
      return null
    })
    setUploadState('idle')
    if (fileInputRef.current) fileInputRef.current.value = ''
  }, [])

  // アンマウント時にプレビュー URL を revoke (リーク防止)。previewUrl が変わったら
  // 前の URL を解放する。
  const prevPreviewUrlRef = useRef<string | null>(null)
  useEffect(() => {
    const current = attachment?.previewUrl ?? null
    const prev = prevPreviewUrlRef.current
    if (prev && prev !== current) URL.revokeObjectURL(prev)
    prevPreviewUrlRef.current = current
    return () => {
      if (current) URL.revokeObjectURL(current)
    }
  }, [attachment?.previewUrl])

  // 010: ファイル選択 → client 検証 → S3 直接アップロード。
  const handlePickFile = useCallback(
    async (file: File) => {
      setError(null)
      // client 検証 (正はサーバー — §7)。外れは即エラーでアップロードに進まない。
      if (!isAllowedImageType(file.type)) {
        setError(m.thread_attach_invalid_type())
        return
      }
      if (file.size > MAX_ATTACHMENT_BYTES || file.size === 0) {
        setError(m.thread_attach_too_large())
        return
      }

      const previewUrl = URL.createObjectURL(file)
      const contentType = file.type as (typeof ALLOWED_IMAGE_TYPES)[number]
      const mySeq = ++uploadSeqRef.current
      // このアップロードが取り消し/差し替えされたか。true なら state を書き戻さず previewUrl だけ解放。
      const superseded = () => uploadSeqRef.current !== mySeq
      const abort = (msg?: string) => {
        URL.revokeObjectURL(previewUrl)
        if (superseded()) return // 既に別操作が state を握っている
        if (msg) setError(msg)
        setAttachment(null)
        setUploadState('idle')
      }

      setAttachment({ file, previewUrl, contentType, s3Key: null })
      setUploadState('uploading')

      try {
        const issued = await createUploadUrlFn({
          data: { conversationId, contentType, sizeBytes: file.size },
        })
        if (superseded()) {
          URL.revokeObjectURL(previewUrl)
          return
        }
        if (!issued.ok) {
          const messages: Record<string, string> = {
            outside_window: m.reply_error_outside_window(),
          }
          abort(messages[issued.error] ?? m.thread_attach_upload_failed())
          return
        }

        const putRes = await fetch(issued.uploadUrl, {
          method: 'PUT',
          headers: { 'content-type': contentType },
          body: file,
        })
        if (superseded()) {
          URL.revokeObjectURL(previewUrl)
          return
        }
        if (!putRes.ok) {
          abort(m.thread_attach_upload_failed())
          return
        }

        setAttachment({ file, previewUrl, contentType, s3Key: issued.s3Key })
        setUploadState('ready')
      } catch {
        abort(m.thread_attach_upload_failed())
      }
    },
    [conversationId],
  )

  const deliver = async (
    data: Parameters<typeof sendReplyFn>[0]['data'],
    reply: OutgoingReply,
  ) => {
    // 会話を移っても送信は続くので、状況は画面の外 (outbox) に置く
    beginSend(reply)
    let outcome: SendOutcome
    try {
      const result = await sendReplyFn({ data })
      if (result.ok) {
        outcome = { status: 'sent' }
      } else {
        // 010: 部分失敗 (テキストは届いたが画像が失敗)。
        const textSent = result.parts?.some((p) => p.kind === 'text' && p.ok) ?? false
        const imageFailed = result.parts?.some((p) => p.kind === 'image' && !p.ok) ?? false
        const errorMessages: Record<string, string> = {
          outside_window: m.reply_error_outside_window(),
          token_expired: m.reply_error_token_expired(),
          meta_error: m.reply_error_meta_failed(),
          validation_failed: m.reply_error_validation_failed(),
        }
        const textFailed = result.parts?.some((p) => p.kind === 'text' && !p.ok) ?? false
        const imageSent = result.parts?.some((p) => p.kind === 'image' && p.ok) ?? false
        outcome =
          textSent && imageFailed
            ? { status: 'partial', message: m.thread_attach_partial_failure() }
            : textFailed && imageSent
              ? { status: 'text_failed', message: m.thread_attach_text_failure() }
              : {
                status: 'failed',
                message:
                  result.details === 'unrestored_placeholder'
                    ? m.reply_error_placeholder()
                    : (errorMessages[result.error] ?? m.reply_error_generic()),
              }
      }
    } catch {
      outcome = { status: 'failed', message: m.reply_error_send_failed() }
    }
    finishSend(reply.conversationId, outcome)
    // 送信済みのバブルを反映
    if (outcome.status !== 'failed') void router.invalidate()
  }

  // 送信の結果を、表示中の返信欄に反映する (押した返信欄とは限らない)
  useEffect(() => {
    const result = takeOutcome(conversationId)
    if (!result) return
    const clearText = () => {
      clearPresented()
      resetSave()
      setBody('')
      setBase(null)
      setDraftStatus(null)
      setHeldDraft(null)
      setAppliedLocally(false)
      keepTextRef.current = false
    }
    // 一部でも届いた送信は、入力欄を空にする。その間に新しい受信があれば知らせる
    if (result.status !== 'failed') {
      setNewMessageNotice(result.inboundId !== latestInboundMessageId)
    }
    if (result.status === 'sent') {
      // 読み込み直す前の古い下書きが入っている場合も消す。別の内容なら残す
      if (bodyRef.current === result.body || bodyRef.current === result.draftBody) clearText()
      setError(null)
      setFeedback(null)
      clearAttachment()
      return
    }
    setError(result.message)
    // 010: 部分失敗では、テキストは二重送信を防ぐため消し、画像だけ再送できるようにする
    if (result.status === 'partial') {
      clearText()
    } else if (result.body && bodyRef.current !== result.body) {
      // 離れている間に届いた下書きは、後から選べるように残す
      if (bodyRef.current && bodyRef.current !== result.draftBody) {
        keepTextRef.current = true
        setHeldDraft({
          ...(baseRef.current ?? { status: 'ready' as const, error: null }),
          body: bodyRef.current,
          metricId: metricIdRef.current,
        })
      }
      setBody(result.body)
    }
    if (result.status === 'text_failed') {
      // 画像は送信済みなので、もう一度送らないように外す
      clearAttachment()
    } else if (result.attachment && !attachment) {
      const { file, contentType, s3Key } = result.attachment
      setAttachment({ file, contentType, s3Key, previewUrl: URL.createObjectURL(file) })
      setUploadState('ready')
    }
    // 結果が変わったときだけ反映する
  }, [outgoing])

  // #86: 押した時点の内容を控えて、猶予の後に送る (それまでは取り消せる)
  const handleSubmit = () => {
    const readyKey = uploadState === 'ready' ? (attachment?.s3Key ?? null) : null
    if (isWindowClosed || uploadState === 'uploading' || sendPending()) return
    if (!body.trim() && readyKey === null) return

    setError(null)
    setNewMessageNotice(false)
    awaitedRef.current = null
    const data = {
      conversationId,
      body,
      // 猶予中・送信中に届いた受信向けの下書きを、サーバーが残せるようにする
      repliedToInboundId: latestInboundMessageId,
      ...(readyKey !== null ? { attachment: { s3Key: readyKey } } : {}),
      ...(metricIdRef.current ? { draftMetricId: metricIdRef.current } : {}),
    }
    const reply: OutgoingReply = {
      conversationId,
      customerName: customerDisplayName(conversation.customer_name, conversation.customer_psid),
      body,
      draftBody: latestDraft?.body ?? '',
      inboundId: latestInboundMessageId,
      attachment:
        attachment && readyKey !== null
          ? { file: attachment.file, contentType: attachment.contentType, s3Key: readyKey }
          : null,
    }
    undoable.start(() => void deliver(data, reply))
  }

  const handleUndoSend = () => undoable.cancel()

  // 保持した下書きは使わず、入力中の内容を下書きとして保存する
  const keepOwnText = () => {
    // 見比べて残すと決めたので、保持していた版に上書きする
    setBase(heldDraft)
    keepTextRef.current = false
    awaitedRef.current = null
    setHeldDraft(null)
    if (draftStatusRef.current === 'ready') scheduleSave()
    textareaRef.current?.focus()
  }

  const applyHeldDraft = (draft: ServerDraft) => {
    setBase(draft)
    keepTextRef.current = false
    awaitedRef.current = null
    setHeldDraft(null)
    setBody(draft.body)
    presentDraft(draft.metricId)
    resetSave()
    setError(null)
    if (draftStatusRef.current !== 'ready') {
      // 後で生成が終わっても、入れた内容を置き換えずに、届いた下書きを保持する
      keepTextRef.current = true
      setAppliedLocally(true)
    }
    textareaRef.current?.focus()
  }

  // #135: サーバーが破棄したと返してから画面を消す。見ている版が古ければ破棄されない
  const discardDraft = async () => {
    const target = discardTarget
    if (!target) return
    setDiscardTarget(null)
    setDiscarding(true)
    setError(null)
    awaitedRef.current = null
    const draftMetricId = metricIdRef.current
    // 応答を待つ間に、定期読み込みで届いていた下書き
    const arrived = () => {
      const latest = latestDraftRef.current
      return latest?.status === 'ready' && isNewerDraft(latest, target) ? latest : null
    }
    try {
      const result = await dismissDraftFn({
        data: {
          conversationId,
          ...(draftMetricId ? { draftMetricId } : {}),
          ...(target.draftId && target.version
            ? {
                shown: {
                  draftId: target.draftId,
                  status: target.status,
                  version: target.version,
                  ...(target.metricId ? { metricId: target.metricId } : {}),
                },
              }
            : {}),
        },
      })
      if (result.dismissed) {
        focusAfterDiscardRef.current = true
        keepTextRef.current = false
        setHeldDraft(null)
        setNewMessageNotice(false)
        resetSave()
        setBody('')
        bodyRef.current = ''
        setBase(null)
        setDraftStatus(null)
        filledForInboundIdRef.current = latestInboundMessageId
        clearPresented()
        const next = arrived()
        if (next && next.draftId !== target.draftId) offerDraft(next, '')
      } else {
        const next = arrived()
        if (next) offerDraft(next, target.body)
        else awaitedRef.current = { body: target.body, draft: target, timedOut: false }
        setError(m.reply_discard_outdated())
      }
    } catch {
      setError(m.reply_discard_failed())
    } finally {
      setDiscarding(false)
      void Promise.resolve(router.invalidate()).catch(() => {})
    }
  }

  // Cmd+Enter shortcut
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      void handleSubmit()
    }
  }

  return (
    <div style={{ padding: '0 20px 16px' }}>
      {/* Draft pending banner */}
      {draftStatus === 'pending' && (
        <DraftBanner
          conversationId={conversationId}
          initialStatus="pending"
          // 005: longer timeout when operator triggered the regenerate; default
          // 60s for auto-batch (#004 preserved UX).
          mode={isRegenerating ? 'regenerate' : 'auto'}
          onReady={handleDraftReady}
          onError={handleRegenerateError}
        />
      )}

      {/* 24h policy countdown banner */}
      {showPolicyWarning && hoursRemaining !== null && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 12px',
            background: 'var(--color-amber-soft)',
            border: '1px solid oklch(0.78 0.13 75 / 0.3)',
            borderRadius: 8,
            fontSize: 12.5,
            color: 'var(--color-amber-ink)',
            marginBottom: 8,
          }}
        >
          <AlertTriIcon size={13} />
          <div>
            <strong>{m.reply_policy_countdown()}</strong>
            <span style={{ marginLeft: 6, opacity: 0.85 }}>
              {m.reply_policy_time_remaining({ hours: Math.floor(hoursRemaining), minutes: Math.floor((hoursRemaining % 1) * 60) })}
            </span>
          </div>
        </div>
      )}

      {/* 24h expired banner */}
      {isWindowClosed && (
        <p
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 12px',
            background: 'var(--color-rose-soft)',
            border: '1px solid oklch(0.65 0.18 20 / 0.3)',
            borderRadius: 8,
            fontSize: 12.5,
            color: 'var(--color-rose-ink)',
            marginBottom: 8,
            margin: '0 0 8px',
          }}
        >
          {m.reply_window_closed_warning()}
        </p>
      )}

      {/* Draft composer card */}
      <div
        style={{
          background: 'var(--color-bg-raised)',
          border: '1px solid var(--color-line)',
          borderLeft: hasDraft ? '3px solid var(--color-primary)' : '1px solid var(--color-line)',
          borderRadius: 10,
          overflow: 'hidden',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        {/* Draft header (only when draft exists) */}
        {hasDraft && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '10px 14px 8px',
              borderBottom: '1px solid var(--color-line)',
              background: 'var(--color-primary-soft)',
            }}
          >
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 11.5,
                fontWeight: 600,
                color: 'var(--color-primary-ink)',
              }}
            >
              <SparkleIcon size={11} />
              {m.reply_ai_suggestion_label()}
            </span>

            {/* Feedback + translate buttons */}
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 4, alignItems: 'center' }}>
              {/* 007: 下書き本文の概要把握用に Google 翻訳を新規タブで開く。
                  対象は最新の textarea 値 (body) — 編集後の文章も翻訳できる。 */}
              {body.trim() && (
                <a
                  href={buildTranslateUrl(body, 'ja')}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={m.thread_translate_aria()}
                  style={{
                    padding: '3px 6px',
                    borderRadius: 5,
                    fontSize: 11,
                    color: 'var(--color-ink-3)',
                    background: 'transparent',
                    border: '1px solid transparent',
                    textDecoration: 'none',
                    cursor: 'pointer',
                    transition: 'all 120ms',
                  }}
                >
                  {m.thread_translate_button()}
                </a>
              )}
              {presentedMetricId && (
                <>
                <button
                  onClick={() => handleFeedback('up')}
                  aria-label={m.reply_feedback_good()}
                  aria-pressed={feedback === 'up'}
                  style={{
                    padding: '3px 6px',
                    borderRadius: 5,
                    fontSize: 11,
                    background: feedback === 'up' ? 'var(--color-green-soft)' : 'transparent',
                    color: feedback === 'up' ? 'var(--color-green-ink)' : 'var(--color-ink-3)',
                    border: feedback === 'up' ? '1px solid oklch(0.68 0.13 155 / 0.3)' : '1px solid transparent',
                    cursor: 'pointer',
                    transition: 'all 120ms',
                  }}
                >
                  <ThumbUpIcon size={11} />
                </button>
                <button
                  onClick={() => handleFeedback('down')}
                  aria-label={m.reply_feedback_bad()}
                  aria-pressed={feedback === 'down'}
                  style={{
                    padding: '3px 6px',
                    borderRadius: 5,
                    fontSize: 11,
                    background: feedback === 'down' ? 'var(--color-rose-soft)' : 'transparent',
                    color: feedback === 'down' ? 'var(--color-rose-ink)' : 'var(--color-ink-3)',
                    border: feedback === 'down' ? '1px solid oklch(0.65 0.18 20 / 0.3)' : '1px solid transparent',
                    cursor: 'pointer',
                    transition: 'all 120ms',
                  }}
                >
                  <ThumbDownIcon size={11} />
                </button>
                </>
              )}
            </div>

            {/* Auto-save pill — real persistence (#83); error state offers retry
                (#84). Only rendered while the draft is 'ready' (the only time a
                save can target it); leaving 'ready' clears saveState below. */}
            <AutoSaveBadge state={saveState} onRetry={flushSave} />
          </div>
        )}

        {/* Textarea */}
        <div style={{ padding: '10px 14px' }}>
          <textarea
            ref={textareaRef}
            value={body}
            onChange={(e) => {
              setNotice('')
              handleBodyChange(e.target.value)
            }}
            onKeyDown={handleKeyDown}
            placeholder={m.reply_placeholder()}
            disabled={isWindowClosed || busy}
            aria-label={m.reply_body_label()}
            rows={4}
            style={{
              width: '100%',
              border: 'none',
              outline: 'none',
              resize: 'vertical',
              fontSize: 14,
              lineHeight: 1.6,
              color: 'var(--color-ink)',
              background: 'transparent',
              opacity: isWindowClosed ? 0.5 : 1,
              minHeight: 80,
            }}
          />
        </div>

        {/* 010: 添付プレビュー (画像サムネイル + 取り消し) */}
        {attachment && (
          <div style={{ padding: '0 14px 8px' }}>
            <div
              style={{
                position: 'relative',
                display: 'inline-block',
                borderRadius: 8,
                overflow: 'hidden',
                border: '1px solid var(--color-line)',
              }}
            >
              <img
                src={attachment.previewUrl}
                alt=""
                style={{
                  display: 'block',
                  maxWidth: 160,
                  maxHeight: 120,
                  objectFit: 'cover',
                  opacity: uploadState === 'uploading' ? 0.5 : 1,
                }}
              />
              {uploadState === 'uploading' && (
                <span
                  className="animate-pulse"
                  style={{
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: 11,
                    color: 'white',
                    background: 'oklch(0 0 0 / 0.35)',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  …
                </span>
              )}
              <button
                type="button"
                onClick={clearAttachment}
                disabled={busy}
                aria-label={m.thread_attach_remove()}
                style={{
                  position: 'absolute',
                  top: 4,
                  right: 4,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 20,
                  height: 20,
                  borderRadius: '50%',
                  border: 'none',
                  color: 'white',
                  background: 'oklch(0 0 0 / 0.55)',
                  cursor: 'pointer',
                }}
              >
                <XIcon size={11} />
              </button>
            </div>
          </div>
        )}

        {/* #86: 入力欄の内容を残して、届いた下書きは選んでから反映する */}
        {heldDraft && !busy && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              margin: '0 14px 8px',
              fontSize: 12,
              color: 'var(--color-ink-3)',
            }}
          >
            <span role="status" style={{ flex: 1, minWidth: 0 }}>
              {m.reply_held_draft()}
              <span
                style={{
                  display: 'block',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  color: 'var(--color-ink-2)',
                }}
              >
                {heldDraft.body}
              </span>
            </span>
            <button
              type="button"
              onClick={() => applyHeldDraft(heldDraft)}
              style={{ fontWeight: 600, textDecoration: 'underline', cursor: 'pointer' }}
            >
              {m.reply_held_draft_use()}
            </button>
            <button
              type="button"
              onClick={keepOwnText}
              style={{ textDecoration: 'underline', cursor: 'pointer' }}
            >
              {m.reply_held_draft_keep()}
            </button>
          </div>
        )}
        {newMessageNotice && (
          <div
            role="status"
            style={{ margin: '0 14px 8px', fontSize: 12, color: 'var(--color-ink-3)' }}
          >
            {m.reply_sent_new_message()}
          </div>
        )}
        {/* #135: 読み上げのため、領域は常に置いて中身だけ替える */}
        <div role="status" style={{ padding: notice ? '0 14px 8px' : 0, fontSize: 12, color: 'var(--color-ink-3)' }}>
          {notice}
        </div>

        {/* #86: 送信の取り消し猶予 */}
        {queued && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              margin: '0 14px 8px',
              padding: '7px 10px',
              background: 'var(--color-primary-soft)',
              borderRadius: 6,
              fontSize: 12.5,
              color: 'var(--color-primary-ink)',
            }}
          >
            <span role="status">{m.reply_send_pending()}</span>
            {/* 毎秒の読み上げを避ける */}
            <span aria-hidden="true">
              {m.reply_send_seconds_left({ seconds: String(undoable.secondsLeft) })}
            </span>
            <button
              ref={undoRef}
              type="button"
              aria-describedby="reply-send-hint"
              onClick={handleUndoSend}
              style={{
                marginLeft: 'auto',
                padding: '5px 12px',
                borderRadius: 6,
                fontWeight: 600,
                background: 'var(--color-bg-raised)',
                border: '1px solid var(--color-line)',
                cursor: 'pointer',
              }}
            >
              {m.reply_send_undo()}
            </button>
            <span id="reply-send-hint" hidden>
              {m.reply_send_undo_hint()}
            </span>
          </div>
        )}

        {((appliedLocally && !hasDraft) || baseVersionless) && body.trim() !== '' && (
          <p
            role="status"
            style={{ margin: '0 14px 8px', fontSize: 12, color: 'var(--color-ink-3)' }}
          >
            {m.reply_held_applied_not_saved()}
          </p>
        )}

        {/* Error message */}
        {error && (
          <div
            role="alert"
            style={{
              margin: '0 14px 8px',
              padding: '7px 10px',
              background: 'var(--color-rose-soft)',
              border: '1px solid oklch(0.65 0.18 20 / 0.25)',
              borderRadius: 6,
              fontSize: 12,
              color: 'var(--color-rose-ink)',
            }}
          >
            {error}
          </div>
        )}

        {/* #85: 失敗した下書きは 1 クリックで再試行できる (指示を付けるなら下の再生成) */}
        {hasFailed && !heldDraft && (
          <div style={{ padding: '0 14px 6px' }}>
            <button
              type="button"
              onClick={() => void handleRegenerateClick()}
              disabled={isRegenerating || busy}
              style={{
                padding: '5px 10px',
                borderRadius: 6,
                fontSize: 12,
                fontWeight: 600,
                color: 'white',
                background: 'var(--color-primary)',
                border: 'none',
                cursor: isRegenerating ? 'not-allowed' : 'pointer',
              }}
            >
              {m.reply_draft_retry()}
            </button>
          </div>
        )}

        {/* 005: one-off regenerate panel. Visible when a draft is ready OR when
            generation failed (retry button). */}
        <div style={{ padding: '0 14px 6px' }}>
          <RegeneratePanel
            isVisible={(hasDraft || hasFailed) && !busy && !heldDraft}
            isRegenerating={isRegenerating}
            instruction={instruction}
            onInstructionChange={setInstruction}
            onRegenerateClick={() => void handleRegenerateClick()}
          />
        </div>

        {/* Footer actions */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 14px 10px',
            borderTop: '1px solid var(--color-line)',
          }}
        >
          {(hasDraft || hasFailed) && !queued && !heldDraft && (
            <button
              disabled={busy}
              onClick={() => {
                discardInboundIdRef.current = latestInboundMessageId
                setNotice('')
                setDiscardTarget(latestDraft)
              }}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                padding: '6px 10px',
                borderRadius: 7,
                fontSize: 12.5,
                fontWeight: 500,
                color: 'var(--color-ink-3)',
                background: 'transparent',
                border: '1px solid var(--color-line)',
                cursor: 'pointer',
                transition: 'all 120ms',
              }}
            >
              <XIcon size={12} />
              {m.reply_discard_button()}
            </button>
          )}

          <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
            {/* 010: 画像添付ボタン (media 有効 & 窓が開いているとき) */}
            {showAttachButton && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) void handlePickFile(file)
                  }}
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={busy || uploadState === 'uploading' || attachment !== null}
                  aria-label={m.thread_attach_image()}
                  title={m.thread_attach_image()}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: '6px 8px',
                    borderRadius: 7,
                    color: 'var(--color-ink-3)',
                    background: 'transparent',
                    border: '1px solid var(--color-line)',
                    cursor: busy || uploadState === 'uploading' || attachment !== null ? 'not-allowed' : 'pointer',
                    opacity: busy || uploadState === 'uploading' || attachment !== null ? 0.5 : 1,
                    transition: 'all 120ms',
                  }}
                >
                  <ImageIcon size={14} />
                </button>
              </>
            )}
            {!isWindowClosed && (
              <span style={{ fontSize: 11, color: 'var(--color-ink-4)', fontFamily: 'var(--font-mono)' }}>
                ⌘↵
              </span>
            )}
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={sendDisabled}
              aria-disabled={sendDisabled}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '7px 14px',
                borderRadius: 8,
                fontSize: 13,
                fontWeight: 600,
                color: 'white',
                background: sendDisabled ? 'var(--color-ink-4)' : 'var(--color-primary)',
                cursor: sendDisabled ? 'not-allowed' : 'pointer',
                opacity: sending ? 0.7 : 1,
                transition: 'background 120ms, opacity 120ms',
              }}
            >
              <SendIcon size={12} />
              {sending ? m.reply_sending_button() : m.reply_send_button()}
            </button>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmOpen}
        title={m.reply_discard_confirm_title()}
        description={m.reply_discard_confirm_description()}
        confirmLabel={m.reply_discard_confirm_action()}
        cancelLabel={m.common_cancel()}
        onConfirm={() => void discardDraft()}
        onCancel={() => setDiscardTarget(null)}
      />
    </div>
  )
}
