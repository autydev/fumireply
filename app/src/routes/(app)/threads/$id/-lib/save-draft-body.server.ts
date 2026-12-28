import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { aiDrafts } from '~/server/db/schema'
import type { TenantTx } from '~/server/db/with-tenant'
import { isShownVersion } from '~/server/services/dismiss-draft'

export const saveDraftBodySchema = z.object({
  conversationId: z.string().uuid(),
  body: z.string(),
  // #140: 入力欄の内容がもとにしている下書きの版。今の版が違えば書かない
  expected: z
    .object({
      draftId: z.string().uuid(),
      version: z.string().max(64),
      metricId: z.string().uuid().optional(),
    })
    .optional(),
})

export type SaveDraftBodyInput = z.infer<typeof saveDraftBodySchema>

export type SaveDraftBodyResult = { ok: true; saved: boolean }

// #83: persists the operator's edits to the conversation's active ready draft so
// a reload restores them (get-conversation returns latest_draft.body).
// Targets status='ready' only — a row that flipped to pending (regenerate) or a
// terminal state (dismissed/superseded) must not be clobbered by a late debounce,
// so those cases fall through to saved:false instead of writing.
export async function handleSaveDraftBody(
  tx: TenantTx,
  data: SaveDraftBodyInput,
): Promise<SaveDraftBodyResult> {
  if (data.expected) {
    // 判定してから書くまでの間に版が替わらないように、行をロックする
    const [current] = await tx
      .select({
        id: aiDrafts.id,
        latencyMs: aiDrafts.latencyMs,
        completionTokens: aiDrafts.completionTokens,
      })
      .from(aiDrafts)
      .where(and(eq(aiDrafts.conversationId, data.conversationId), eq(aiDrafts.status, 'ready')))
      .for('update')
    if (!current || !(await isShownVersion(tx, current, data.expected))) {
      return { ok: true, saved: false }
    }
  }

  const rows = await tx
    .update(aiDrafts)
    .set({ body: data.body, updatedAt: new Date() })
    .where(
      and(
        eq(aiDrafts.conversationId, data.conversationId),
        eq(aiDrafts.status, 'ready'),
        data.expected ? eq(aiDrafts.id, data.expected.draftId) : undefined,
      ),
    )
    .returning({ id: aiDrafts.id })

  return { ok: true, saved: rows.length > 0 }
}
