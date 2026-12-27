import { and, eq, inArray } from 'drizzle-orm'
import { aiDrafts } from '~/server/db/schema'
import type { TenantTx } from '~/server/db/with-tenant'

// 返信を送ったら、下書きは役目を終える。生成に失敗した下書き (failed) も破棄して、再試行の
// エラー表示を消し、送れなくなった版の比較用ハッシュを消去の対象にする (#129)。
export function consumeDraft(tx: TenantTx, conversationId: string) {
  return tx
    .update(aiDrafts)
    .set({ status: 'dismissed', updatedAt: new Date() })
    .where(
      and(
        eq(aiDrafts.conversationId, conversationId),
        inArray(aiDrafts.status, ['pending', 'ready', 'failed']),
      ),
    )
}
