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
// 残す場合は、今回の送信で作った行 (sentMessageIds、送信に失敗したパーツの行も含む) の
// timestamp を、その新しいテキスト受信の直前に寄せる。ai-worker は送信状態を見ずに
// 「最後の outbound より後のテキスト受信」だけを未返信とみなすため、失敗した画像の行が
// 新しい受信より後に残っていると、それが境界になって下書きが作られない。
// 返信はその受信より前の内容への返事なので、時刻を寄せても順序の意味は変わらない。
// echo 行を引き継いだ場合も、その行の id を渡せば同じ扱いになる。
// 複数パーツは渡された順に 1ms ずつずらす。同時刻だと表示順が id の並びで決まり、
// 画像がテキストより上に表示されることがあるため。
// 戻り値は、最後の行を寄せた後の timestamp (寄せていない場合は null)。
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
      let lastAdjusted: Date | null = null
      for (const [index, id] of sentMessageIds.entries()) {
        // 最後の行が新しい受信の 1ms 前になるよう、順に 1ms ずつずらす
        const adjusted = new Date(newText.getTime() - (sentMessageIds.length - index))
        const adjustedRows = await tx
          .update(messages)
          .set({ timestamp: adjusted })
          .where(
            and(
              eq(messages.conversationId, conversationId),
              eq(messages.direction, 'outbound'),
              eq(messages.id, id),
              gte(messages.timestamp, newText),
            ),
          )
          .returning({ id: messages.id })
        if (index === sentMessageIds.length - 1 && adjustedRows.length > 0) {
          lastAdjusted = adjusted
        }
      }
      return lastAdjusted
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
