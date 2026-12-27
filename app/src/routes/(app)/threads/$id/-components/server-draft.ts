import type { ConversationDetail } from '../-lib/get-conversation.fn'

export type ServerDraft = NonNullable<ConversationDetail['latest_draft']>

// #135: 別の版の下書きか。自動保存は本文だけを変えるので、本文ではなく版で見分ける。
// 版の情報がないときだけ、本文を比べる。
export function isNewerDraft(next: ServerDraft, prev: ServerDraft) {
  const key = (d: ServerDraft) => [d.draftId, d.version, d.metricId].join('|')
  if (next.version || next.metricId || prev.version || prev.metricId) return key(next) !== key(prev)
  return next.body !== prev.body
}
