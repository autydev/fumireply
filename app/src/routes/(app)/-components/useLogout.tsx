import { useEffect, useRef, useState } from 'react'
import { useRouter } from '@tanstack/react-router'
import { ConfirmDialog } from '~/components/ui/confirm-dialog'
import { logoutFn } from '~/server/fns/logout.fn'
import { m } from '~/paraglide/messages'
import { hasQueuedSend, resetOutbox, trackSends } from './outbox'
import { resetSearch } from '../inbox/-components/useConversationSearch'

type Phase = 'idle' | 'confirm' | 'waiting' | 'failed' | 'timeout' | 'error'

// #138: ログアウトの前に返信を送り切る。待つ間は画面を操作できないようにし、
// 送れなかったときは勝手にログアウトしない
export function useLogout() {
  const router = useRouter()
  const [phase, setPhase] = useState<Phase>('idle')
  // 連打で 2 回進まないように、描画を待たずに見る
  const busyRef = useRef(false)
  const sendsRef = useRef<ReturnType<typeof trackSends> | null>(null)

  const stop = () => {
    sendsRef.current?.stop()
    sendsRef.current = null
    busyRef.current = false
    setPhase('idle')
  }

  const leave = async () => {
    setPhase('waiting')
    try {
      await logoutFn()
    } catch {
      setPhase('error')
      return
    }
    // ログアウトできてから消す。失敗したときは、送信の失敗の記録を残す
    resetOutbox()
    resetSearch()
    try {
      await router.navigate({ to: '/login', search: { returnTo: undefined, error: undefined } })
      stop()
    } catch {
      // セッションはもう切れているので、画面には戻さず、ページごと読み込み直して移る (#141)
      window.location.assign('/login')
    }
  }

  const settle = async () => {
    const sends = sendsRef.current
    if (!sends) return
    setPhase('waiting')
    const result = await sends.settle()
    if (result === 'sent') await leave()
    else setPhase(result)
  }

  const logout = () => {
    if (busyRef.current) return
    busyRef.current = true
    sendsRef.current = trackSends()
    // 猶予中なら、取り消せなくなることを先に伝える
    if (hasQueuedSend()) setPhase('confirm')
    else void settle()
  }

  const dialog = (
    <>
      <ConfirmDialog
        open={phase === 'confirm'}
        title={m.logout_queued_title()}
        description={m.logout_queued_description()}
        confirmLabel={m.logout_queued_action()}
        cancelLabel={m.common_cancel()}
        onConfirm={() => void settle()}
        onCancel={stop}
      />
      <ConfirmDialog
        open={phase === 'failed' || phase === 'timeout'}
        title={phase === 'timeout' ? m.logout_timeout_title() : m.logout_failed_title()}
        description={
          phase === 'timeout' ? m.logout_timeout_description() : m.logout_failed_description()
        }
        confirmLabel={m.logout_anyway()}
        cancelLabel={m.logout_back()}
        onConfirm={() => void leave()}
        onCancel={stop}
      />
      <ConfirmDialog
        open={phase === 'error'}
        title={m.logout_error_title()}
        description={m.logout_error_description()}
        confirmLabel={m.logout_retry()}
        cancelLabel={m.logout_back()}
        onConfirm={() => void leave()}
        onCancel={stop}
      />
      <WaitingDialog open={phase === 'waiting'} />
    </>
  )

  return { logout, dialog }
}

// 閉じられないモーダル。開いている間は、後ろの画面を操作できない
function WaitingDialog({ open }: { open: boolean }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    else if (!open && dialog.open) dialog.close()
  }, [open])

  return (
    <dialog
      ref={ref}
      className="confirm-dialog"
      aria-label={m.logout_waiting()}
      onCancel={(e) => e.preventDefault()}
      // Esc を続けて押すと閉じるブラウザがあるので、開き直す
      onClose={() => {
        if (open) ref.current?.showModal()
      }}
    >
      <p role="status">{m.logout_waiting()}</p>
    </dialog>
  )
}
