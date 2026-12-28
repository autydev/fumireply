import { createServerFn } from '@tanstack/react-start'
import { and, desc, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { authMiddleware } from '~/server/middleware/auth-middleware'
import { aiDrafts } from '~/server/db/schema'
import { withTenant } from '~/server/db/with-tenant'
import { latestMetricId } from '~/server/services/draft-metric-lookup'
import { draftVersion } from '~/server/services/dismiss-draft'

const inputSchema = z.object({ conversationId: z.string().uuid() })

export type DraftStatus = {
  status: 'pending' | 'ready' | 'failed'
  body: string | null
  // 005: surfaces the error column. When status='ready' but error is non-null,
  // the previous regenerate attempt failed and the body is the *pre-regenerate*
  // draft. Client uses this to show a transient toast without overwriting the
  // textarea.
  error: string | null
  // #116: 計測用の下書きの版の ID
  metricId?: string | null
  // #140: 自動保存の版ガードに使う
  draftId?: string
  version?: string
}

export const getDraftStatusFn = createServerFn({ method: 'POST' })
  .middleware([authMiddleware])
  .inputValidator(inputSchema)
  .handler(async ({ data, context }): Promise<DraftStatus> => {
    return withTenant(context.user.tenantId, async (tx) => {
      const rows = await tx
        .select({
          id: aiDrafts.id,
          status: aiDrafts.status,
          body: aiDrafts.body,
          error: aiDrafts.error,
          latencyMs: aiDrafts.latencyMs,
          completionTokens: aiDrafts.completionTokens,
        })
        .from(aiDrafts)
        .where(
          and(
            eq(aiDrafts.conversationId, data.conversationId),
            // #85: failed も返す。返さないと、生成の失敗が「下書きなし」に見える。
            inArray(aiDrafts.status, ['pending', 'ready', 'failed']),
          ),
        )
        .orderBy(desc(aiDrafts.createdAt))
        .limit(1)

      if (rows.length === 0) {
        // No active draft: either dismissed/sent or never created — stop polling.
        return { status: 'ready' as const, body: null, error: null }
      }

      const raw = rows[0].status
      const status: 'pending' | 'ready' | 'failed' =
        raw === 'ready' || raw === 'failed' ? raw : 'pending'
      const metricId = await latestMetricId(tx, rows[0].id)
      return {
        status,
        body: rows[0].body ?? null,
        error: rows[0].error ?? null,
        ...(metricId ? { metricId } : {}),
        draftId: rows[0].id,
        version: draftVersion(rows[0]),
      }
    })
  })
