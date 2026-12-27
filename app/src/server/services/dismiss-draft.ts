import { and, desc, eq, inArray } from 'drizzle-orm'
import { aiDrafts } from '~/server/db/schema'
import type { TenantTx } from '~/server/db/with-tenant'
import { latestMetricId } from '~/server/services/draft-metric-lookup'

// 下書きの行は新しい受信でも使い回すので、行の ID だけでは版が分からない。生成のたびに
// ワーカーが書き、自動保存では変わらない値を版の印にする (#135)。
export function draftVersion(row: { latencyMs: number | null; completionTokens: number | null }) {
  return `${row.latencyMs ?? ''}:${row.completionTokens ?? ''}`
}

// 画面で見ている下書き
export type ShownDraft = { draftId: string; status: string; version: string; metricId?: string }

// 版の印は偶然一致することがあるので、生成のたびに変わる計測の版も比べる。片方にしかない、
// または読めなかった場合は、違う下書きとして扱う (#140)
export async function isShownVersion(
  tx: TenantTx,
  row: { id: string; latencyMs: number | null; completionTokens: number | null },
  shown: Omit<ShownDraft, 'status'>,
): Promise<boolean> {
  if (row.id !== shown.draftId || draftVersion(row) !== shown.version) return false
  return (await latestMetricId(tx, row.id)) === (shown.metricId ?? null)
}

// #135: 画面で見ている下書きが、今も最新で同じ版のときだけ破棄する。まだ読み込まれていない
// 新しい下書き (生成中を含む) があれば、何もしないで false を返す。
export async function dismissDraft(
  tx: TenantTx,
  conversationId: string,
  shown?: ShownDraft,
): Promise<boolean> {
  const rows = await tx
    .select({
      id: aiDrafts.id,
      status: aiDrafts.status,
      latencyMs: aiDrafts.latencyMs,
      completionTokens: aiDrafts.completionTokens,
    })
    .from(aiDrafts)
    .where(
      and(
        eq(aiDrafts.conversationId, conversationId),
        inArray(aiDrafts.status, ['pending', 'ready', 'failed']),
      ),
    )
    .orderBy(desc(aiDrafts.createdAt))
    .for('update')

  const latest = rows[0]
  if (!latest) return true
  // 版を送らない (更新前の画面の) 呼び出しは、従来通りすべて破棄する
  if (shown && (latest.status !== shown.status || !(await isShownVersion(tx, latest, shown)))) {
    return false
  }

  await tx
    .update(aiDrafts)
    .set({ status: 'dismissed', updatedAt: new Date() })
    .where(
      inArray(
        aiDrafts.id,
        rows.map((row) => row.id),
      ),
    )
  return true
}
