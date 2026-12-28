import { and, eq, exists, ilike, or, sql } from 'drizzle-orm'
import { conversations, messages } from '~/server/db/schema'
import type { TenantTx } from '~/server/db/with-tenant'

type LastMessageInfo = { body: string | null; direction: string | null } | null

const DEFAULT_LIMIT = 50
export const SEARCH_MAX_LENGTH = 100

export function queryConversations(tx: TenantTx, q?: string) {
  const term = q?.trim()
  // % と _ は文字として探す
  const pattern = term ? `%${term.replace(/[\\%_]/g, '\\$&')}%` : null
  const matches = pattern
    ? or(
        ilike(conversations.customerName, pattern),
        ilike(conversations.customerPsid, pattern),
        exists(
          tx
            .select({ one: sql`1` })
            .from(messages)
            .where(and(eq(messages.conversationId, conversations.id), ilike(messages.body, pattern))),
        ),
      )
    : undefined

  return (
    tx
      .select({
        id: conversations.id,
        customerPsid: conversations.customerPsid,
        customerName: conversations.customerName,
        lastMessageAt: conversations.lastMessageAt,
        lastInboundAt: conversations.lastInboundAt,
        createdAt: conversations.createdAt,
        unreadCount: conversations.unreadCount,
        // Single correlated subquery returns body+direction as JSON, avoiding two round-trips
        lastMessageInfo: sql<LastMessageInfo>`(
          SELECT json_build_object('body', body, 'direction', direction)
          FROM messages
          WHERE conversation_id = conversations.id
          ORDER BY timestamp DESC LIMIT 1
        )`,
      })
      .from(conversations)
      .where(matches)
      // NULLS LAST: conversations with no messages yet sort below those with messages
      .orderBy(sql`${conversations.lastMessageAt} DESC NULLS LAST`)
      .limit(DEFAULT_LIMIT)
  )
}
