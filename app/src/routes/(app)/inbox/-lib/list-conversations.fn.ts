import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { authMiddleware } from '~/server/middleware/auth-middleware'
import { withTenant } from '~/server/db/with-tenant'
import { queryConversations, SEARCH_MAX_LENGTH } from './query-conversations.server'

export type ConversationSummary = {
  id: string
  customer_psid: string
  customer_name: string | null
  last_message_at: string
  last_inbound_at: string | null
  unread_count: number
  last_message_preview: string
  last_message_direction: 'inbound' | 'outbound'
  within_24h_window: boolean
}

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000

export const listConversationsFn = createServerFn({ method: 'POST' })
  .middleware([authMiddleware])
  // #87: q があるときは、顧客名・PSID・本文の部分一致で絞る
  .inputValidator(z.object({ q: z.string().max(SEARCH_MAX_LENGTH).optional() }).optional())
  .handler(async ({ data, context }) => {
    const rows = await withTenant(context.user.tenantId, async (tx) => {
      return queryConversations(tx, data?.q)
    })

    const now = Date.now()

    const result: ConversationSummary[] = rows.map((row) => {
      const info = row.lastMessageInfo
      return {
        id: row.id,
        customer_psid: row.customerPsid,
        customer_name: row.customerName ?? null,
        // Fall back to createdAt (always non-null) rather than epoch for conversations
        // that have not yet received any messages
        last_message_at: (row.lastMessageAt ?? row.createdAt).toISOString(),
        last_inbound_at: row.lastInboundAt?.toISOString() ?? null,
        unread_count: row.unreadCount,
        last_message_preview: (info?.body ?? '').slice(0, 100),
        last_message_direction: (info?.direction ?? 'inbound') as 'inbound' | 'outbound',
        within_24h_window: row.lastInboundAt
          ? now - new Date(row.lastInboundAt).getTime() < TWENTY_FOUR_HOURS_MS
          : false,
      }
    })

    return { conversations: result }
  })
