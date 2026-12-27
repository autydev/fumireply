import { and, eq, isNull, or } from 'drizzle-orm'
import { conversations, draftMetrics } from '~/server/db/schema'
import { withTenant, type TenantTx } from '~/server/db/with-tenant'
import { maskText, severity } from '../../../../shared/metrics'
import { safely } from './draft-metric-lookup'

// #123: 送信か破棄が確定したら古い版はもう送れないので、比較用ハッシュを消す。置き換えの
// 時点では消さない (入力欄に残った古い版が送られた場合に判定できなくなる)。
const clearSupersededHashes = (tx: TenantTx, conversationId: string) =>
  tx
    .update(draftMetrics)
    .set({ fpNorm: null, fpLoose: null, fpFacts: null })
    .where(
      and(eq(draftMetrics.conversationId, conversationId), eq(draftMetrics.outcome, 'superseded')),
    )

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
      await clearSupersededHashes(tx, conversationId)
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
      await clearSupersededHashes(tx, conversationId)
    }),
  )
}
