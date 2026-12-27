import { useSyncExternalStore } from 'react'

// #86: 会話を離れた後に送信が失敗した返信。入力欄がもうないので、画面全体で伝える。
export type SendFailure = { conversationId: string; customerName: string }

const NONE: SendFailure[] = []
let failures = NONE
const listeners = new Set<() => void>()

function update(next: SendFailure[]) {
  failures = next
  for (const listener of listeners) listener()
}

export function reportSendFailure(failure: SendFailure) {
  update([...failures.filter((f) => f.conversationId !== failure.conversationId), failure])
}

export function dismissSendFailure(conversationId: string) {
  update(failures.filter((f) => f.conversationId !== conversationId))
}

export function useSendFailures() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => failures,
    () => NONE,
  )
}
