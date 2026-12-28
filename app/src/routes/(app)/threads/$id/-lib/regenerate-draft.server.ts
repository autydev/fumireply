import { and, desc, eq, inArray } from 'drizzle-orm'
import { aiDrafts } from '~/server/db/schema'
import type { TenantTx } from '~/server/db/with-tenant'

// 再生成を頼まれた下書きを pending に戻し、その ID を返す。対象がなければ null。
//
// #85: model を空にするのは、再生成中の目印。ai-worker は、この依頼より前に投入された
// 自動生成ジョブに、本文のある pending の行を書き換えさせない。
export async function markDraftForRegenerate(
  tx: TenantTx,
  conversationId: string,
): Promise<string | null> {
  const flip = { status: 'pending', model: null, error: null, updatedAt: new Date() }

  // Prefer an existing active (pending/ready) draft — the normal regenerate path.
  const active = await tx
    .update(aiDrafts)
    .set(flip)
    .where(
      and(
        eq(aiDrafts.conversationId, conversationId),
        inArray(aiDrafts.status, ['pending', 'ready']),
      ),
    )
    .returning({ id: aiDrafts.id })
  if (active.length > 0) return active[0].id

  // No active draft: retry after a failed generation. Revive the single most
  // recent failed row (targeted by id) so the pending/ready unique index is
  // never violated by a concurrently-created pending draft.
  const [failed] = await tx
    .select({ id: aiDrafts.id })
    .from(aiDrafts)
    .where(and(eq(aiDrafts.conversationId, conversationId), eq(aiDrafts.status, 'failed')))
    .orderBy(desc(aiDrafts.createdAt))
    .limit(1)
  if (!failed) return null

  const revived = await tx
    .update(aiDrafts)
    .set(flip)
    .where(eq(aiDrafts.id, failed.id))
    .returning({ id: aiDrafts.id })
  return revived[0]?.id ?? null
}
