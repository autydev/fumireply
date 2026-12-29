import { and, desc, eq, inArray } from 'drizzle-orm'
import { aiDrafts, messages } from '~/server/db/schema'
import type { TenantTx } from '~/server/db/with-tenant'

// 返信を送ったら、下書きは役目を終える。生成に失敗した下書き (failed) も破棄して、再試行の
// エラー表示を消し、送れなくなった版の比較用ハッシュを消去の対象にする (#129)。
//
// #86: repliedToInboundId は送信を押した時点の最新受信。猶予中や送信中に新しい受信があれば、
// 下書きはその受信向けかもしれないので残す。undefined (古い画面) なら従来通り破棄する。
// 呼ぶ側は、同じ tx で先に conversations の行を更新しておくこと。受信の取り込みも先に同じ行を
// ロックするので、比較と破棄の間に新しい受信と下書きが割り込まない。
export async function consumeDraft(
  tx: TenantTx,
  conversationId: string,
  repliedToInboundId?: string | null,
): Promise<void> {
  if (repliedToInboundId !== undefined) {
    // 画面の latestInboundMessageId と同じ定義 (種類を問わず、timestamp が最後の受信)
    const [latest] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.direction, 'inbound')))
      .orderBy(desc(messages.timestamp), desc(messages.id))
      .limit(1)
    if ((latest?.id ?? null) !== repliedToInboundId) return
  }

  await tx
    .update(aiDrafts)
    .set({ status: 'dismissed', updatedAt: new Date() })
    .where(
      and(
        eq(aiDrafts.conversationId, conversationId),
        inArray(aiDrafts.status, ['pending', 'ready', 'failed']),
      ),
    )
}
