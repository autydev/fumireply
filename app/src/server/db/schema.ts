import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'

// 009: messages.attachments の 1 要素。s3Key が null のときは「取得不可」
// (ダウンロード失敗/サイズ超過) または保存対象外 (sticker/unknown) を表す。
export interface MessageAttachment {
  index: number
  type: 'image' | 'video' | 'audio' | 'file' | 'sticker' | 'unknown'
  s3Key: string | null
  contentType?: string
  sizeBytes?: number
}

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea'
  },
})

export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 255 }).notNull(),
    slug: varchar('slug', { length: 64 }).notNull().unique(),
    plan: varchar('plan', { length: 32 }).notNull().default('free'),
    stripeCustomerId: varchar('stripe_customer_id', { length: 64 }),
    status: varchar('status', { length: 20 }).notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('tenants_status_idx').on(t.status)],
)

export const connectedPages = pgTable(
  'connected_pages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    pageId: varchar('page_id', { length: 64 }).notNull().unique(),
    pageName: varchar('page_name', { length: 255 }).notNull(),
    pageAccessTokenEncrypted: bytea('page_access_token_encrypted').notNull(),
    webhookVerifyTokenSsmKey: varchar('webhook_verify_token_ssm_key', { length: 255 }).notNull(),
    connectedAt: timestamp('connected_at', { withTimezone: true }).notNull().defaultNow(),
    isActive: boolean('is_active').notNull().default(true),
    customPrompt: text('custom_prompt'),
    // Free-text market-rate / price guide for the shop's products. Injected into
    // the AI draft system prompt so pricing questions can be answered from it.
    priceGuide: text('price_guide'),
    priceGuideDataAsOf: date('price_guide_data_as_of'),
    priceGuideDataAsOfSource: text('price_guide_data_as_of_source'),
  },
  (t) => [
    index('connected_pages_tenant_id_idx').on(t.tenantId),
    check(
      'connected_pages_custom_prompt_length',
      sql`${t.customPrompt} IS NULL OR char_length(${t.customPrompt}) <= 2000`,
    ),
    check(
      'connected_pages_price_guide_length',
      sql`${t.priceGuide} IS NULL OR char_length(${t.priceGuide}) <= 4000`,
    ),
  ],
)

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    pageId: uuid('page_id')
      .notNull()
      .references(() => connectedPages.id, { onDelete: 'restrict' }),
    customerPsid: varchar('customer_psid', { length: 64 }).notNull(),
    customerName: varchar('customer_name', { length: 255 }),
    lastInboundAt: timestamp('last_inbound_at', { withTimezone: true }),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
    unreadCount: integer('unread_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    summary: text('summary'),
    lastSummarizedAt: timestamp('last_summarized_at', { withTimezone: true }),
    tonePreset: varchar('tone_preset', { length: 20 }),
    customPrompt: text('custom_prompt'),
    note: text('note'),
  },
  (t) => [
    unique('conversations_page_id_customer_psid_key').on(t.pageId, t.customerPsid),
    index('conversations_tenant_id_last_message_at_idx').on(t.tenantId, t.lastMessageAt),
    index('conversations_tenant_id_idx').on(t.tenantId),
    check(
      'conversations_tone_preset_values',
      sql`${t.tonePreset} IS NULL OR ${t.tonePreset} IN ('friendly', 'professional', 'concise')`,
    ),
    check(
      'conversations_custom_prompt_length',
      sql`${t.customPrompt} IS NULL OR char_length(${t.customPrompt}) <= 1000`,
    ),
    check(
      'conversations_note_length',
      sql`${t.note} IS NULL OR char_length(${t.note}) <= 1000`,
    ),
  ],
)

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    direction: varchar('direction', { length: 10 }).notNull(),
    metaMessageId: varchar('meta_message_id', { length: 128 }).unique(),
    body: text('body').notNull(),
    messageType: varchar('message_type', { length: 20 }).notNull().default('text'),
    timestamp: timestamp('timestamp', { withTimezone: true }).notNull(),
    sendStatus: varchar('send_status', { length: 20 }),
    sendError: text('send_error'),
    sentByAuthUid: uuid('sent_by_auth_uid'),
    // 009: 添付情報 (NULL = 添付なし or 本機能以前のレガシー行)。
    // 添付ゼロ件のときは [] ではなく NULL に統一する (data-model.md)。
    attachments: jsonb('attachments').$type<MessageAttachment[] | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('messages_tenant_id_conversation_id_timestamp_idx').on(
      t.tenantId,
      t.conversationId,
      t.timestamp,
    ),
    index('messages_tenant_id_idx').on(t.tenantId),
  ],
)

export const aiDrafts = pgTable(
  'ai_drafts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    // Conversation-scoped: a conversation has at most one active (pending/ready)
    // draft, enforced by the partial unique index below.
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    // Anchor: the inbound message that triggered the current draft. Nullable and
    // no longer unique — kept for reference, not identity.
    messageId: uuid('message_id').references(() => messages.id, { onDelete: 'set null' }),
    // 'pending' | 'ready' | 'failed' | 'dismissed' (sent/discarded) | 'superseded'
    status: varchar('status', { length: 20 }).notNull(),
    body: text('body'),
    model: varchar('model', { length: 64 }),
    error: text('error'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    latencyMs: integer('latency_ms'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('ai_drafts_tenant_id_idx').on(t.tenantId),
    uniqueIndex('ai_drafts_active_per_conversation')
      .on(t.conversationId)
      .where(sql`status IN ('pending', 'ready')`),
  ],
)

// P0 計測 (#116)。定義: specs/011-p0-metrics/definition.md
// 本文はマスキング後のみ。fp* は重大度判定用のハッシュで、判定後に NULL にする。
export const draftMetrics = pgTable(
  'draft_metrics',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    draftId: uuid('draft_id').references(() => aiDrafts.id, { onDelete: 'set null' }),
    triggerType: text('trigger_type').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    model: text('model'),
    promptVersion: text('prompt_version').notNull(),
    priceGuideDataAsOf: date('price_guide_data_as_of'),
    priceGuideDataAsOfSource: text('price_guide_data_as_of_source'),
    priceGuideHash: text('price_guide_hash'),
    settingsHash: text('settings_hash'),
    maskingVersion: text('masking_version').notNull(),
    classifierVersion: text('classifier_version'),
    category: text('category'),
    unansweredMessageIds: uuid('unanswered_message_ids').array().notNull().default(sql`'{}'`),
    historyMessageIds: uuid('history_message_ids').array().notNull().default(sql`'{}'`),
    summaryUsed: boolean('summary_used').notNull().default(false),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    latencyMs: integer('latency_ms'),
    instructionMasked: text('instruction_masked'),
    draftMasked: text('draft_masked'),
    fpNorm: text('fp_norm'),
    fpLoose: text('fp_loose'),
    fpFacts: text('fp_facts'),
    presentedAt: timestamp('presented_at', { withTimezone: true }),
    outcome: text('outcome'),
    outcomeAt: timestamp('outcome_at', { withTimezone: true }),
    sentMessageId: uuid('sent_message_id').references(() => messages.id, { onDelete: 'set null' }),
    sentMasked: text('sent_masked'),
    severityAuto: smallint('severity_auto'),
    severityManual: smallint('severity_manual'),
    rating: smallint('rating'),
  },
  (t) => [
    index('draft_metrics_tenant_created_idx').on(t.tenantId, t.createdAt),
    index('draft_metrics_conversation_idx').on(t.conversationId),
    check('draft_metrics_trigger_type', sql`${t.triggerType} IN ('auto', 'regenerate')`),
    check(
      'draft_metrics_category',
      sql`${t.category} IN ('price', 'purchase', 'product', 'shipping', 'stock', 'other')`,
    ),
    check('draft_metrics_outcome', sql`${t.outcome} IN ('sent', 'discarded', 'superseded')`),
    check('draft_metrics_severity_auto', sql`${t.severityAuto} BETWEEN 0 AND 3`),
    check('draft_metrics_severity_manual', sql`${t.severityManual} BETWEEN 0 AND 3`),
    check('draft_metrics_rating', sql`${t.rating} IN (-1, 1)`),
  ],
)

export const deletionLog = pgTable(
  'deletion_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    psidHash: varchar('psid_hash', { length: 64 }).notNull(),
    confirmationCode: varchar('confirmation_code', { length: 32 }).notNull().unique(),
    deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('deletion_log_tenant_id_psid_hash_idx').on(t.tenantId, t.psidHash)],
)
