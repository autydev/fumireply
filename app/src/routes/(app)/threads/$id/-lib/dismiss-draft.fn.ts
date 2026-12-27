import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { authMiddleware } from '~/server/middleware/auth-middleware'
import { withTenant } from '~/server/db/with-tenant'
import { dismissDraft } from '~/server/services/dismiss-draft'
import { clearDeadHashes, markDiscarded } from '~/server/services/draft-metrics'

const inputSchema = z.object({
  conversationId: z.string().uuid(),
  // #116: 入力欄に入っていた下書きの版
  draftMetricId: z.string().uuid().optional(),
  // #135: 画面で見ている下書き
  shown: z
    .object({
      draftId: z.string().uuid(),
      status: z.enum(['pending', 'ready', 'failed']),
      version: z.string().max(64),
      metricId: z.string().uuid().optional(),
    })
    .optional(),
})

// Marks the conversation's draft as dismissed so it is not re-shown after the
// operator discards it. Includes 'failed' so discarding also clears a draft whose
// generation failed (and its retry error). Idempotent — a no-op when there is no
// active draft. #135: does nothing when a newer draft replaced the shown one.
export const dismissDraftFn = createServerFn({ method: 'POST' })
  .middleware([authMiddleware])
  .inputValidator(inputSchema)
  .handler(async ({ data, context }) => {
    const dismissed = await withTenant(context.user.tenantId, (tx) =>
      dismissDraft(tx, data.conversationId, data.shown),
    )
    if (!dismissed) return { ok: true as const, dismissed }

    if (data.draftMetricId) {
      await markDiscarded(context.user.tenantId, data.conversationId, data.draftMetricId)
    }
    await clearDeadHashes(context.user.tenantId, data.conversationId)
    return { ok: true as const, dismissed }
  })
