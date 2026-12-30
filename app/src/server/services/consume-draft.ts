import { and, asc, eq, gt, gte, inArray, or } from 'drizzle-orm'
import { aiDrafts, messages } from '~/server/db/schema'
import type { TenantTx } from '~/server/db/with-tenant'

// 返信を送ったら、下書きは役目を終える。生成に失敗した下書き (failed) も破棄して、再試行の
// エラー表示を消し、送れなくなった版の比較用ハッシュを消去の対象にする (#129)。
//
// #86: repliedToInboundId は送信を押した時点の最新受信 (種類を問わない)。押した後に
// テキストの受信があれば、下書きはその受信向けかもしれないので残す。画像やスタンプの
// 受信では webhook が下書きに触れないため、それだけでは残さない (残すと、送ったばかりの
// 下書きが入力欄に戻って二重送信の恐れがある)。undefined (古い画面) なら従来通り破棄する。
// 呼ぶ側は、同じ tx で先に conversations の行を更新しておくこと。受信の取り込みも先に同じ行を
// ロックするので、比較と破棄の間に新しい受信と下書きが割り込まない。
//
// 残す場合は、今回送った返信 (sentMessageIds) の timestamp を、その新しいテキスト受信の
// 直前に寄せる。ai-worker は「最後の送信より後のテキスト受信」だけを未返信とみなすため、
// 猶予中に届いた受信より後に返信が記録されていると、生成が始まる前に下書きが破棄される。
// 返信はその受信より前の内容への返事なので、時刻を寄せても順序の意味は変わらない。
// echo 行を引き継いだ場合も、その行の id を渡せば同じ扱いになる。
// 戻り値は、寄せた後の timestamp (寄せていない場合は null)。
export async function consumeDraft(
  tx: TenantTx,
  conversationId: string,
  repliedToInboundId?: string | null,
  sentMessageIds: string[] = [],
): Promise<Date | null> {
  if (repliedToInboundId !== undefined) {
    const newText = await earliestNewTextInbound(tx, conversationId, repliedToInboundId)
    if (newText) {
      if (sentMessageIds.length === 0) return null
      const adjusted = new Date(newText.getTime() - 1)
      const adjustedRows = await tx
        .update(messages)
        .set({ timestamp: adjusted })
        .where(
          and(
            eq(messages.conversationId, conversationId),
            eq(messages.direction, 'outbound'),
            inArray(messages.id, sentMessageIds),
            gte(messages.timestamp, newText),
          ),
        )
        .returning({ id: messages.id })
      return adjustedRows.length > 0 ? adjusted : null
    }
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
  return null
}

// 押した時点の最新受信より後に届いたテキスト受信のうち、最も早いものの timestamp。
// なければ null。押した時点に受信がなければ (null)、テキスト受信があればそれが新しい。
// 押した時点の受信が見つからない場合は、新しいかどうか判定できないので null (破棄) にする。
async function earliestNewTextInbound(
  tx: TenantTx,
  conversationId: string,
  repliedToInboundId: string | null,
): Promise<Date | null> {
  let after: ReturnType<typeof or> | undefined
  if (repliedToInboundId !== null) {
    const [pressed] = await tx
      .select({ timestamp: messages.timestamp })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.id, repliedToInboundId)))
      .limit(1)
    if (!pressed) return null
    // 画面の latestInboundMessageId と同じ並び (timestamp、同時刻は id) で「後」を決める
    after = or(
      gt(messages.timestamp, pressed.timestamp),
      and(eq(messages.timestamp, pressed.timestamp), gt(messages.id, repliedToInboundId)),
    )
  }

  const [newText] = await tx
    .select({ timestamp: messages.timestamp })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, conversationId),
        eq(messages.direction, 'inbound'),
        eq(messages.messageType, 'text'),
        after,
      ),
    )
    .orderBy(asc(messages.timestamp), asc(messages.id))
    .limit(1)
  return newText?.timestamp ?? null
}
