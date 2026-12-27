'use client'

import { useEffect, useId, useRef } from 'react'

// #86: 取り返しのつかない操作の前に出す確認。標準の <dialog> を使い、フォーカスの閉じ込め、
// Esc、閉じた後のフォーカスの戻し先はブラウザに任せる。初期フォーカスは安全な「やめる」側。
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
}: {
  open: boolean
  title: string
  description: string
  confirmLabel: string
  cancelLabel: string
  onConfirm: () => void
  onCancel: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const descriptionId = useId()

  // <dialog> は常に置いたまま開閉する (先に要素を消すと、フォーカスが戻らない)
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) {
      dialog.showModal()
      cancelRef.current?.focus()
    } else if (!open && dialog.open) {
      dialog.close()
    }
  }, [open])

  return (
    <dialog
      ref={ref}
      role="alertdialog"
      className="confirm-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      // Esc などでブラウザが閉じた場合。こちらから close() した場合は open が false
      onClose={() => {
        if (open) onCancel()
      }}
    >
      {open && (
        <>
          <h2 id={titleId}>{title}</h2>
          <p id={descriptionId}>{description}</p>
          <div className="confirm-dialog__actions">
            <button ref={cancelRef} type="button" onClick={onCancel}>
              {cancelLabel}
            </button>
            <button type="button" className="confirm-dialog__confirm" onClick={onConfirm}>
              {confirmLabel}
            </button>
          </div>
        </>
      )}
    </dialog>
  )
}
