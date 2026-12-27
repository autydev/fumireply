import { desc, eq } from 'drizzle-orm'
import { draftMetrics } from '~/server/db/schema'
import type { TenantTx } from '~/server/db/with-tenant'

// #116: 画面の読み込みで使う参照だけを分けている。draft-metrics.ts は node:crypto に依存し、
// ここから読み込むとクライアント向けのバンドルに混ざるため。

export async function safely<T>(event: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    console.error({
      event,
      error: (err as Error).name,
      code: (err as { code?: string }).code,
    })
    return fallback
  }
}

/** 下書きの最新の版の ID。画面がどの版を表示したかを追うために返す。 */
export function latestMetricId(tx: TenantTx, draftId: string): Promise<string | null> {
  return safely('draft_metric_lookup_failed', null, () =>
    // savepoint: 失敗しても呼び出し元のトランザクションを中断させない
    tx.transaction(async (sp) => {
      const [row] = await sp
        .select({ id: draftMetrics.id })
        .from(draftMetrics)
        .where(eq(draftMetrics.draftId, draftId))
        .orderBy(desc(draftMetrics.createdAt))
        .limit(1)
      return row?.id ?? null
    }),
  )
}
