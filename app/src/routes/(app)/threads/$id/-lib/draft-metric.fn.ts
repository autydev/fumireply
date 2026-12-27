import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { authMiddleware } from '~/server/middleware/auth-middleware'
import { markPresented, rateDraft } from '~/server/services/draft-metrics'

// #116: 下書きの版が入力欄に入ったことと、👍👎 を記録する。

const target = { conversationId: z.string().uuid(), draftMetricId: z.string().uuid() }

export const markDraftPresentedFn = createServerFn({ method: 'POST' })
  .middleware([authMiddleware])
  .inputValidator(z.object(target))
  .handler(async ({ data, context }) => {
    await markPresented(context.user.tenantId, data.conversationId, data.draftMetricId)
    return { ok: true }
  })

export const rateDraftFn = createServerFn({ method: 'POST' })
  .middleware([authMiddleware])
  .inputValidator(z.object({ ...target, rating: z.union([z.literal(1), z.literal(-1), z.null()]) }))
  .handler(async ({ data, context }) => {
    await rateDraft(context.user.tenantId, data.conversationId, data.draftMetricId, data.rating)
    return { ok: true }
  })
