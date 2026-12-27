import { and, eq, inArray, isNull, or } from 'drizzle-orm'
import { aiDrafts, conversations, draftMetrics } from '~/server/db/schema'
import { withTenant } from '~/server/db/with-tenant'
import { maskText, severity } from '../../../../shared/metrics'
import { safely } from './draft-metric-lookup'

// #116: 返信画面側の計測。どの関数も例外を外へ出さない (返信送信を止めないため)。

const owned = (id: string, conversationId: string) =>
  and(eq(draftMetrics.id, id), eq(draftMetrics.conversationId, conversationId))

export function markPresented(tenantId: string, conversationId: string, id: string) {
  return safely('draft_metric_presented_failed', undefined, () =>
    withTenant(tenantId, async (tx) => {
      await tx
        .update(draftMetrics)
        .set({ presentedAt: new Date() })
        .where(and(owned(id, conversationId), isNull(draftMetrics.presentedAt)))
    }),
  )
}

export function rateDraft(
  tenantId: string,
  conversationId: string,
  id: string,
  rating: 1 | -1 | null,
) {
  return safely('draft_metric_rating_failed', undefined, () =>
    withTenant(tenantId, async (tx) => {
      await tx.update(draftMetrics).set({ rating }).where(owned(id, conversationId))
    }),
  )
}

export function markDiscarded(tenantId: string, conversationId: string, id: string) {
  return safely('draft_metric_discarded_failed', undefined, () =>
    withTenant(tenantId, async (tx) => {
      await tx
        .update(draftMetrics)
        .set({
          outcome: 'discarded',
          outcomeAt: new Date(),
          fpNorm: null,
          fpLoose: null,
          fpFacts: null,
        })
        .where(
          and(
            owned(id, conversationId),
            or(isNull(draftMetrics.outcome), eq(draftMetrics.outcome, 'superseded')),
          ),
        )
    }),
  )
}

export function markSent(input: {
  tenantId: string
  conversationId: string
  id: string
  messageId: string
  body: string
}) {
  const { tenantId, conversationId, id, messageId, body } = input
  return safely('draft_metric_sent_failed', undefined, () =>
    withTenant(tenantId, async (tx) => {
      // 送信中に新しい版ができた場合 (superseded) も、表示していた版を sent にする。
      const open = and(
        owned(id, conversationId),
        or(isNull(draftMetrics.outcome), eq(draftMetrics.outcome, 'superseded')),
      )
      const [row] = await tx
        .select({
          norm: draftMetrics.fpNorm,
          loose: draftMetrics.fpLoose,
          facts: draftMetrics.fpFacts,
          presentedAt: draftMetrics.presentedAt,
        })
        .from(draftMetrics)
        .where(open)
      if (!row?.norm || !row.loose || !row.facts) return

      const [conv] = await tx
        .select({ customerName: conversations.customerName })
        .from(conversations)
        .where(eq(conversations.id, conversationId))

      const now = new Date()
      await tx
        .update(draftMetrics)
        .set({
          outcome: 'sent',
          outcomeAt: now,
          presentedAt: row.presentedAt ?? now,
          sentMessageId: messageId,
          sentMasked: maskText(body, conv?.customerName),
          severityAuto: severity({ norm: row.norm, loose: row.loose, facts: row.facts }, body),
          fpNorm: null,
          fpLoose: null,
          fpFacts: null,
        })
        .where(open)
    }),
  )
}

// #123 / #129: 送信か破棄が確定したら、もう送れない版の比較用ハッシュを消す。対象は
// superseded の行と、破棄済み (dismissed) の下書きに残る未確定の行 (画面に出なかった版)。
// 版の ID がない送信・破棄でも呼ぶ。markSent より後に呼ぶこと (判定にハッシュを使うため)。
// dismissed の下書きは復活せず、確定後の生成は別の下書き行になるので、巻き込まない。
export function clearDeadHashes(tenantId: string, conversationId: string) {
  return safely('draft_metric_hash_cleanup_failed', undefined, () =>
    withTenant(tenantId, async (tx) => {
      const dismissed = tx
        .select({ id: aiDrafts.id })
        .from(aiDrafts)
        .where(and(eq(aiDrafts.conversationId, conversationId), eq(aiDrafts.status, 'dismissed')))
      await tx
        .update(draftMetrics)
        .set({ fpNorm: null, fpLoose: null, fpFacts: null })
        .where(
          and(
            eq(draftMetrics.conversationId, conversationId),
            or(
              eq(draftMetrics.outcome, 'superseded'),
              and(isNull(draftMetrics.outcome), inArray(draftMetrics.draftId, dismissed)),
            ),
          ),
        )
    }),
  )
}
