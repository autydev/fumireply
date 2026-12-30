import { createHash, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { dbAdmin } from '~/server/db/client'
import { conversations, deletionLog } from '~/server/db/schema'
import {
  conversationMediaPrefix,
  deleteConversationMedia,
  type ConversationRef,
} from './delete-conversation-media'

// Lambda のタイムアウト (30 秒) より前に打ち切り、行のロックを残さない。
const MEDIA_BUDGET_MS = 20_000

export interface DeleteUserDataResult {
  confirmationCode: string
  /** 削除した会話の数。0 なら何も削除していない。 */
  conversationCount: number
}

/**
 * Deletes all data for a given Messenger PSID across all tenants and
 * records an audit entry in deletion_log.
 *
 * @param psid  - Plain-text Facebook Page-Scoped ID from Meta's callback
 * @param hashSalt - Salt for SHA-256 PSID hash (from SSM)
 * @param options.db - 手動削除の CLI が自分の接続を渡すためのもの
 * @param options.mediaBudgetMs - 添付の削除にかけてよい時間
 */
export async function deleteUserData(
  psid: string,
  hashSalt: string,
  { db = dbAdmin, mediaBudgetMs = MEDIA_BUDGET_MS }: { db?: typeof dbAdmin; mediaBudgetMs?: number } = {},
): Promise<DeleteUserDataResult> {
  const confirmationCode = randomUUID().replace(/-/g, '')
  const psidHash = createHash('sha256').update(hashSalt + psid).digest('hex')
  const deadline = Date.now() + mediaBudgetMs
  let removed: ConversationRef[] = []

  // DELETE...RETURNING collapses tenant identification and deletion into a
  // single statement, eliminating the TOCTOU window that a prior SELECT→DELETE
  // pattern would have under READ COMMITTED isolation.
  await db.transaction(async (tx) => {
    const deleted = await tx
      .delete(conversations)
      .where(eq(conversations.customerPsid, psid))
      .returning({ id: conversations.id, tenantId: conversations.tenantId })

    if (deleted.length === 0) return

    // 添付は S3 にあり cascade で消えない (#78)。ここで失敗したら例外で DB の
    // 削除も戻し、削除できていないのに完了を返さないようにする。
    await deleteConversationMedia(deleted, { deadline })

    await tx.insert(deletionLog).values({
      tenantId: deleted[0].tenantId,
      psidHash,
      confirmationCode,
    })
    removed = deleted
  })

  if (removed.length > 0) {
    // 発行済みのアップロード URL や受信中の保存で、削除中に置かれた分をもう一度消す。
    // ここでは行が消えているので、失敗は配下をログに残して手で消せるようにする。
    try {
      await deleteConversationMedia(removed, { deadline })
    } catch (err) {
      console.error(
        JSON.stringify({
          event: 'data_deletion_media_sweep_failed',
          error: err instanceof Error ? err.name : 'unknown',
          prefixes: removed.map(conversationMediaPrefix),
        }),
      )
    }
  }

  return { confirmationCode, conversationCount: removed.length }
}
