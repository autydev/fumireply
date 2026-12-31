import type { SQSEvent, SQSHandler, SQSRecord } from 'aws-lambda'
import Anthropic from '@anthropic-ai/sdk'
import { and, asc, desc, eq, gt, inArray, lte, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { dbAdmin } from './db/client'
import { withTenant } from './db/with-tenant'
import { aiDrafts, connectedPages, conversations, messages } from './db/schema'
import { clearDeadHashes, recordDraftMetric } from './metrics'
import { getSsmParameter } from './services/ssm'
import {
  BASE_SYSTEM_PROMPT,
  LANGUAGE_DIRECTIVE,
  buildAdditionalSystemPrompt,
  buildOperatorInstructionBlock,
  buildUserPrompt,
} from './prompt'
import { processSummaryJob } from './summary'
import { enqueueAutoBatchFollowup } from './services/sqs'
import { DRAFT_DEBOUNCE_SECONDS, RECENT_MESSAGES_CAP, UNANSWERED_CAP } from './config'

const DRAFT_BODY_SCHEMA = z.object({
  jobType: z.literal('draft').optional().default('draft'),
  conversationId: z.string().uuid(),
  triggerMessageId: z.string().uuid().optional(),
  // 005: one-off regenerate jobs (from app's regenerate-draft.fn.ts)
  triggerType: z.enum(['regenerate']).optional(),
  instruction: z.string().max(1000).optional(),
  // #85: 再生成を頼まれた下書き
  draftId: z.string().uuid().optional(),
})

// Legacy { messageId } jobs enqueued before the conversation-scoped migration.
const LEGACY_DRAFT_BODY_SCHEMA = z.object({
  messageId: z.string().uuid(),
})

const SUMMARY_BODY_SCHEMA = z.object({
  jobType: z.literal('summary'),
  conversationId: z.string().uuid(),
  enqueuedAt: z.string().optional(),
})

const ANTHROPIC_API_KEY_SSM =
  process.env.ANTHROPIC_API_KEY_SSM_KEY ?? '/fumireply/review/anthropic/api-key'
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5-20251001'
// 008: the whole retry ladder must finish inside the Lambda timeout (60s,
// terraform/modules/ai-worker-lambda/main.tf) so a slow Anthropic response can
// never kill the job mid-flight and leave the draft 'pending'.
// Worst case: 3 attempts × 15s + delays (1s + 3s) = 49s; ≈55s with DB/SSM.
const ANTHROPIC_TIMEOUT_MS = 15_000
const RETRY_DELAYS_MS = [1000, 3000]
// 008: must equal maxReceiveCount in terraform/modules/queue/main.tf. On the
// final receive, processDraftJob writes a terminal draft state instead of
// rethrowing, so a failed job can never leave its draft stuck in 'pending'.
const MAX_RECEIVE_COUNT = 3

interface ApiError {
  status?: number
}

interface HistoryItem {
  direction: string
  body: string
  messageType: string
}

// #85: 再生成に失敗しても、前の本文があれば見せ続ける (005)。本文がない下書き (生成に
// 失敗した行の再試行) は failed に戻して、画面に失敗を出せるようにする。
const keepBodyVisibleStatus = sql`case when coalesce(${aiDrafts.body}, '') = '' then 'failed' else 'ready' end`

// #85: pending の行は、自動生成を待ち始めたときにだけ updated_at が進む (webhook は投入を
// 省くときは進めない)。投入より後に進んでいれば再生成中とみなす。余裕は時計のずれの分。
const CLOCK_SKEW_MARGIN_MS = 5_000

function notTouchedSince(enqueuedAt: Date) {
  return lte(aiDrafts.updatedAt, new Date(enqueuedAt.getTime() + CLOCK_SKEW_MARGIN_MS))
}

// #85: ready の行の本文は、その時刻までに始めた生成のものか。開始時刻 (会話を読む前) は
// updated_at - latency_ms で分かる。記録がなければ最後の更新時刻で見る。
function generationStartedBy(time: Date) {
  return sql`${aiDrafts.updatedAt} - coalesce(${aiDrafts.latencyMs}, 0) * interval '1 millisecond' <= ${time.toISOString()}::timestamptz`
}

// #85: 遅れた自動生成ジョブが、再試行や指示つきの再生成の結果を消さないようにする条件。
function writableByAutoJob(enqueuedAt: Date) {
  return or(
    // 生成を待っている行。再生成中の行に書くと、再生成が失敗したときに前の本文が残らない。
    and(eq(aiDrafts.status, 'pending'), notTouchedSince(enqueuedAt)),
    // 本文がある行。投入より後に始めた生成の結果は、成功の本文も、再生成が失敗して戻った
    // 前の本文も残す。
    and(eq(aiDrafts.status, 'ready'), generationStartedBy(enqueuedAt)),
  )
}

type AiDraftUpdate =
  | {
      status: 'ready'
      body: string
      model: string
      promptTokens: number
      completionTokens: number
      // 005: clear any previous regenerate-error marker on a fresh successful write
      error: null
    }
  | { status: 'failed'; error: string }
  // 005: regenerate-only failure path — keep status='ready' so the previous body
  // remains visible to the operator; surface the failure via the error column.
  | { status: 'ready'; error: string }

async function callAnthropicWithRetry(
  client: Anthropic,
  userPrompt: string,
  systemBlocks: Anthropic.TextBlockParam[],
): Promise<Anthropic.Message> {
  let lastError: unknown = null

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await client.messages.create({
        model: ANTHROPIC_MODEL,
        max_tokens: 300,
        system: systemBlocks,
        messages: [{ role: 'user', content: userPrompt }],
      })
    } catch (err) {
      const status = (err as ApiError).status
      // Non-retryable 4xx (except 429)
      if (status !== undefined && status >= 400 && status < 500 && status !== 429) {
        throw err
      }
      lastError = err
      if (attempt < RETRY_DELAYS_MS.length) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
      }
    }
  }

  throw lastError
}

// Marks the conversation's draft as dismissed — used when there is nothing to
// answer (the unanswered batch is empty). A leftover 'failed' draft is moot too.
// #85: ジョブの投入後、かつ最後の返信後に変わった下書き (再生成の依頼やその結果) は残す。
async function dismissActiveDraft(
  tenantId: string,
  conversationId: string,
  enqueuedAt: Date | undefined,
  lastOutboundAt: Date | null,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    await tx
      .update(aiDrafts)
      .set({ status: 'dismissed', updatedAt: new Date() })
      .where(
        and(
          eq(aiDrafts.conversationId, conversationId),
          inArray(aiDrafts.status, ['pending', 'ready', 'failed']),
          enqueuedAt
            ? or(
                eq(aiDrafts.status, 'failed'),
                notTouchedSince(enqueuedAt),
                lastOutboundAt
                  ? or(
                      and(eq(aiDrafts.status, 'pending'), lte(aiDrafts.updatedAt, lastOutboundAt)),
                      // 返信より前に始めた生成は、返信のあとに書き終えていても古い
                      and(eq(aiDrafts.status, 'ready'), generationStartedBy(lastOutboundAt)),
                    )
                  : undefined,
              )
            : undefined,
        ),
      )
    await clearDeadHashes(tx, conversationId)
  })
}

async function processDraftJob(input: {
  conversationId: string
  triggerMessageId?: string
  triggerType?: 'regenerate'
  instruction?: string
  draftId?: string
  // #85: SQS に投入した時刻 (再配信しても変わらない)
  enqueuedAt?: Date
  // 008: 1-based SQS delivery attempt (ApproximateReceiveCount) — drives the
  // unexpected-error handling below.
  receiveCount: number
}): Promise<void> {
  const { conversationId, triggerType, receiveCount } = input
  const isRegenerate = triggerType === 'regenerate'

  // 1. Resolve tenant_id with service role (bypasses RLS). Kept outside the
  // outer catch: without a tenant we cannot write a terminal draft state, so a
  // failure here falls through to SQS retry / DLQ unchanged.
  const rows = await dbAdmin
    .select({ tenantId: conversations.tenantId })
    .from(conversations)
    .where(eq(conversations.id, conversationId))

  if (rows.length === 0) {
    console.info({ event: 'conversation_not_found', conversationId })
    return
  }

  const { tenantId } = rows[0]

  // 008: an unexpected throw below (DB, SSM, prompt build — the Anthropic call
  // has its own catch) must not leave the draft stuck in 'pending'. Non-final
  // receives rethrow so SQS retries transient failures; the final receive
  // writes a terminal state instead. See contracts/draft-failure-handling.md.
  try {
    await generateDraft({ ...input, tenantId, isRegenerate })
  } catch (err) {
    const willRetry = receiveCount < MAX_RECEIVE_COUNT
    console.error({
      event: 'draft_job_unexpected_error',
      conversationId,
      receiveCount,
      willRetry,
      error: String(err),
    })
    if (willRetry) throw err

    // Final receive: terminal state per the 005 failure semantics (auto jobs
    // fail; regenerate keeps the previous body visible). If this write itself
    // throws, the record goes to the DLQ.
    const update: AiDraftUpdate = isRegenerate
      ? { status: 'ready', error: 'internal_error' }
      : { status: 'failed', error: 'internal_error' }
    let terminalStatus: string | undefined
    await withTenant(tenantId, async (tx) => {
      const [row] = await tx
        .update(aiDrafts)
        .set({
          ...update,
          ...(isRegenerate ? { status: keepBodyVisibleStatus } : {}),
          latencyMs: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(aiDrafts.conversationId, conversationId),
            // #85: 自動生成の失敗で、あとから成功した下書きを壊さない
            inArray(aiDrafts.status, isRegenerate ? ['pending', 'ready'] : ['pending']),
            !isRegenerate && input.enqueuedAt ? writableByAutoJob(input.enqueuedAt) : undefined,
          ),
        )
        .returning({ status: aiDrafts.status })
      terminalStatus = row?.status
    })
    if (isRegenerate) {
      console.info({
        event: 'draft_regenerate_failed',
        conversationId,
        error: 'internal_error',
        latencyMs: null,
      })
    }
    console.info({
      // #85: 書く下書きがなかったときは、保存したように見せない
      event: terminalStatus ? 'draft_persisted' : 'draft_persist_skipped',
      conversationId,
      status: terminalStatus ?? update.status,
      latencyMs: null,
      ...(isRegenerate ? { triggerType: 'regenerate' as const } : {}),
    })
  }
}

// Steps 2–5 of the draft job (read state → prompt → Anthropic → persist).
// 008: extracted from processDraftJob so its outer catch can convert unexpected
// throws into a terminal draft state.
async function generateDraft(input: {
  conversationId: string
  triggerMessageId?: string
  instruction?: string
  draftId?: string
  enqueuedAt?: Date
  tenantId: string
  isRegenerate: boolean
}): Promise<void> {
  const { conversationId, instruction, draftId, enqueuedAt, tenantId, isRegenerate } = input

  // 005: log the regenerate entry once we've resolved the tenant. instruction
  // body itself is NOT logged — only its length — to avoid leaking operator text.
  if (isRegenerate) {
    console.info({
      event: 'draft_regenerate_started',
      conversationId,
      instruction_length: instruction?.length ?? 0,
    })
  }

  // 2. Read latest-inbound + settings + unanswered batch + context in one RLS tx
  type Outcome = 'generate' | 'no_unanswered'
  // Cast keeps the union type so reassignments inside the tx callback below are
  // not narrowed away by control-flow analysis.
  let outcome: Outcome = 'no_unanswered' as Outcome
  let history: HistoryItem[] = []
  let unanswered: Array<{ id: string; body: string }> = []
  let historyIds: string[] = []
  let customerName: string | null = null
  let priceGuideDataAsOf: string | null = null
  let priceGuideDataAsOfSource: string | null = null
  let pagePrompt: string | null = null
  let priceGuide: string | null = null
  let tonePreset: string | null = null
  let customerPrompt: string | null = null
  let summary: string | null = null
  // 005: capture latest inbound id seen at job start. After a successful regen
  // we re-check this to decide whether to self-enqueue an auto-batch follow-up.
  let latestInboundIdAtStart: string | null = null
  let lastOutboundAt: Date | null = null

  // #85: 会話を読む前の時刻。これより後に届いた受信は、本文に含まれないことがある。
  // latency_ms はここから測るので、読み取りと SSM の時間も含む
  const startMs = Date.now()

  await withTenant(tenantId, async (tx) => {
    // Coalesce: a job always generates for the CURRENT latest unanswered batch,
    // not for whatever message it was triggered by. The batch below reads every
    // unanswered inbound since the last outbound, so an earlier job that fires
    // after a newer message simply produces a draft covering the newer message
    // too ("adopt the newest"). The webhook's stale-pending guard prevents
    // redundant duplicate jobs, so this normally runs once per burst.
    const [latestInbound] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.direction, 'inbound'),
          eq(messages.messageType, 'text'),
        ),
      )
      .orderBy(desc(messages.timestamp), desc(messages.id))
      .limit(1)

    if (!latestInbound) {
      // 005: regenerate from history-only is allowed even with no inbound at all
      // (e.g., operator regenerating a draft on a freshly-created conversation).
      // Auto-batch keeps current dismiss-on-empty behavior.
      if (!isRegenerate) {
        outcome = 'no_unanswered'
        return
      }
    } else {
      latestInboundIdAtStart = latestInbound.id
    }

    // Conversation settings + page custom_prompt + page price_guide.
    // #123: 失敗した文は Postgres のトランザクション全体を中断させるので、try/catch だけでは
    // 後続のクエリが 25P02 になる。fail-open するクエリは savepoint (tx.transaction) で包む。
    let convoSettings: {
      summary: string | null
      lastSummarizedAt: Date | null
      tonePreset: string | null
      customPrompt: string | null
      pageCustomPrompt: string | null
      pagePriceGuide: string | null
      customerName: string | null
      priceGuideDataAsOf?: string | null
      priceGuideDataAsOfSource?: string | null
    } | null = null

    const logFetchFailed = (err: unknown) =>
      console.error({
        event: 'draft_settings_fetch_failed',
        tenantId,
        conversationId,
        error: String(err),
      })

    // #127: 相場と基準日が別の時点の値にならないよう、1 つの文で読む。
    const readSettings = (withDataAsOf: boolean) =>
      tx.transaction(async (sp) => {
        const [convo] = await sp
          .select({
            summary: conversations.summary,
            lastSummarizedAt: conversations.lastSummarizedAt,
            tonePreset: conversations.tonePreset,
            customPrompt: conversations.customPrompt,
            pageCustomPrompt: connectedPages.customPrompt,
            pagePriceGuide: connectedPages.priceGuide,
            customerName: conversations.customerName,
            ...(withDataAsOf && {
              priceGuideDataAsOf: connectedPages.priceGuideDataAsOf,
              priceGuideDataAsOfSource: connectedPages.priceGuideDataAsOfSource,
            }),
          })
          .from(conversations)
          .leftJoin(connectedPages, eq(conversations.pageId, connectedPages.id))
          .where(eq(conversations.id, conversationId))
        return convo ?? null
      })

    try {
      convoSettings = await readSettings(true)
    } catch (err) {
      logFetchFailed(err)
      // 相場の基準日は 0006 で増えた列。未適用でも他の設定が落ちないように、除いて読み直す。
      try {
        convoSettings = await readSettings(false)
      } catch (retryErr) {
        logFetchFailed(retryErr)
        // Fail-open: continue with all null settings
      }
    }

    pagePrompt = convoSettings?.pageCustomPrompt ?? null
    priceGuide = convoSettings?.pagePriceGuide ?? null
    priceGuideDataAsOf = convoSettings?.priceGuideDataAsOf ?? null
    priceGuideDataAsOfSource = convoSettings?.priceGuideDataAsOfSource ?? null
    tonePreset = convoSettings?.tonePreset ?? null
    customerPrompt = convoSettings?.customPrompt ?? null
    summary = convoSettings?.summary ?? null
    customerName = convoSettings?.customerName ?? null

    // Unanswered batch boundary = last outbound message timestamp.
    // 008 (#75): must be a typed-column select — a raw sql`max(...)` fragment is
    // returned as a string by the postgres-js driver (only typed columns are
    // mapped to Date), which crashes the gt() comparison below at runtime.
    const [lastOut] = await tx
      .select({ ts: messages.timestamp })
      .from(messages)
      .where(
        and(eq(messages.conversationId, conversationId), eq(messages.direction, 'outbound')),
      )
      .orderBy(desc(messages.timestamp))
      .limit(1)
    lastOutboundAt = lastOut?.ts ?? null
    const lastOutboundTs = lastOut?.ts ?? new Date(0)

    const unansweredRows = await tx
      .select({ id: messages.id, body: messages.body })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.direction, 'inbound'),
          eq(messages.messageType, 'text'),
          gt(messages.timestamp, lastOutboundTs),
        ),
      )
      .orderBy(asc(messages.timestamp))
      .limit(UNANSWERED_CAP)

    // 005: on regenerate, don't dismiss on empty — operator may want to redraft
    // from history alone. Auto-batch path keeps current dismiss behavior.
    if (unansweredRows.length === 0 && !isRegenerate) {
      outcome = 'no_unanswered'
      return
    }
    unanswered = unansweredRows

    // Context window (003): text history after the summary cursor.
    const cursor = convoSettings?.lastSummarizedAt ?? new Date(0)
    const historyDesc = await tx
      .select({
        id: messages.id,
        direction: messages.direction,
        body: messages.body,
        messageType: messages.messageType,
      })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.messageType, 'text'),
          gt(messages.timestamp, cursor),
        ),
      )
      .orderBy(desc(messages.timestamp))
      .limit(RECENT_MESSAGES_CAP)

    history = historyDesc.reverse()
    historyIds = historyDesc.map((h) => h.id)
    outcome = 'generate'
  })

  if (outcome === 'no_unanswered') {
    await dismissActiveDraft(tenantId, conversationId, enqueuedAt, lastOutboundAt)
    console.info({ event: 'draft_no_unanswered', conversationId })
    return
  }

  // 3. Build system prompt blocks (unchanged from 003)
  const additionalText = buildAdditionalSystemPrompt({
    pagePrompt,
    priceGuide,
    tonePreset: tonePreset as 'friendly' | 'professional' | 'concise' | null,
    customerPrompt,
    summary,
  })

  const systemBlocks: Anthropic.TextBlockParam[] = [
    { type: 'text', text: BASE_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
  ]
  if (additionalText) {
    systemBlocks.push({ type: 'text', text: additionalText })
  }
  // 005: operator instruction sits BETWEEN additional and LANGUAGE_DIRECTIVE so
  // it overrides shop policy / tone / customer / summary without disturbing the
  // language-selection rule (which is the final block).
  const operatorBlock = buildOperatorInstructionBlock(instruction)
  if (operatorBlock) {
    systemBlocks.push({ type: 'text', text: operatorBlock })
  }
  systemBlocks.push({ type: 'text', text: LANGUAGE_DIRECTIVE })

  const _pp = pagePrompt as string | null
  const _pg = priceGuide as string | null
  const _cp = customerPrompt as string | null
  const _sm = summary as string | null
  console.info({
    event: 'draft_batch_composed',
    tenantId,
    conversationId,
    page_prompt_present: _pp != null && _pp.trim() !== '',
    price_guide_present: _pg != null && _pg.trim() !== '',
    tone_present: tonePreset !== null,
    customer_prompt_present: _cp != null && _cp.trim() !== '',
    summary_present: _sm != null && _sm.trim() !== '',
    unanswered_count: unanswered.length,
    history_count: history.length,
  })

  // 4. Call Anthropic OUTSIDE any DB transaction — no connection held during API latency
  // 005 follow-up: pass the operator instruction so it is also re-echoed as the
  // final directive of the user turn (not just the system block).
  const userPrompt = buildUserPrompt(history, unanswered, instruction)
  const apiKey = await getSsmParameter(ANTHROPIC_API_KEY_SSM)
  const anthropic = new Anthropic({ apiKey, timeout: ANTHROPIC_TIMEOUT_MS, maxRetries: 0 })

  let update: AiDraftUpdate

  try {
    const response = await callAnthropicWithRetry(anthropic, userPrompt, systemBlocks)

    const draftBody = response.content
      .filter((b) => b.type === 'text')
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('')

    if (!draftBody) {
      // 005: regen failure keeps the existing body visible (status='ready').
      update = isRegenerate
        ? { status: 'ready', error: 'unexpected_response_type' }
        : { status: 'failed', error: 'unexpected_response_type' }
    } else {
      const usage = response.usage as Anthropic.Usage & {
        cache_creation_input_tokens?: number
        cache_read_input_tokens?: number
      }
      update = {
        status: 'ready',
        body: draftBody,
        model: response.model,
        promptTokens:
          (usage.input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0),
        completionTokens: usage.output_tokens,
        // 005: clear any prior regenerate-error marker on a fresh successful write.
        error: null,
      }
    }
  } catch (err) {
    const status = (err as ApiError).status
    let error = 'unknown_error'
    if (status === 401) error = 'auth_failed'
    else if (status === 400) error = 'bad_request'
    else if (status === 429 || (status !== undefined && status >= 500)) error = 'server_error'

    console.error({ event: 'anthropic_error', conversationId, status, error })
    update = isRegenerate ? { status: 'ready', error } : { status: 'failed', error }
  }

  // updated_at - latency_ms が開始時刻になるように、同じ時点の値を書く
  const finishedAt = new Date()
  const latencyMs = finishedAt.getTime() - startMs

  // 5. Write result to the conversation's active draft. Target both 'pending' and
  // 'ready' so a regeneration (a later coalesced job) is not lost when an earlier
  // job already flipped the row to 'ready' during this job's generation window.
  // 005: regen failure path writes status='ready' + error column WITHOUT touching
  // body/model/tokens so the previous draft remains visible.
  //
  // #116 / #123: 本文と計測行は同じトランザクションで確定する (画面が版の ID を
  // 取りこぼさない)。下書き行を先に更新してロックを取るので、並行ジョブがあっても
  // 「最後に書いた本文」と「最新の版」は一致する。
  let persistedStatus: string | undefined
  await withTenant(tenantId, async (tx) => {
    const values = {
      ...update,
      ...(isRegenerate && !('body' in update) ? { status: keepBodyVisibleStatus } : {}),
      latencyMs,
      updatedAt: finishedAt,
    }
    // #85: 自動生成の失敗で書くのは、生成を待っている行だけ。再試行がすでに成功していれば残す
    const writable = !isRegenerate && !('body' in update) ? ['pending'] : ['pending', 'ready']
    let [draft] = await tx
      .update(aiDrafts)
      .set(values)
      .where(
        and(
          eq(aiDrafts.conversationId, conversationId),
          inArray(aiDrafts.status, writable),
          !isRegenerate && enqueuedAt ? writableByAutoJob(enqueuedAt) : undefined,
        ),
      )
      .returning({ id: aiDrafts.id, status: aiDrafts.status })

    // #85: 再生成を待つ間に、遅れた自動生成の失敗で failed になることがある。
    // 有効な下書きがほかになければ、頼まれた行に本文を書く
    if (!draft && isRegenerate && draftId && 'body' in update) {
      ;[draft] = await tx
        .update(aiDrafts)
        .set(values)
        .where(
          and(
            eq(aiDrafts.id, draftId),
            eq(aiDrafts.conversationId, conversationId),
            eq(aiDrafts.status, 'failed'),
          ),
        )
        .returning({ id: aiDrafts.id, status: aiDrafts.status })
    }
    persistedStatus = draft?.status

    // #127: 生成中に破棄などで下書きがなくなった場合は、本文がどこにも出ないので記録しない。
    if (draft && update.status === 'ready' && 'body' in update) {
      // 失敗しても下書き生成は続ける (recordDraftMetric は例外を外へ出さない)。
      await recordDraftMetric(tx, {
        tenantId,
        conversationId,
        draftId: draft.id,
        isRegenerate,
        instruction,
        customerName,
        draftBody: update.body,
        model: update.model,
        promptTokens: update.promptTokens,
        completionTokens: update.completionTokens,
        latencyMs,
        pagePrompt,
        priceGuide,
        priceGuideDataAsOf,
        priceGuideDataAsOfSource,
        tonePreset,
        customerPrompt,
        summaryUsed: !!summary,
        unansweredMessageIds: unanswered.map((u) => u.id),
        historyMessageIds: historyIds,
      })
    }
  })

  // 005: dedicated log for the regen failure (status stays ready, but the user
  // sees an error toast). Easier than scanning draft_persisted lines.
  if (isRegenerate && 'error' in update && update.status === 'ready' && update.error) {
    console.info({
      event: 'draft_regenerate_failed',
      conversationId,
      error: update.error,
      latencyMs,
    })
  }

  console.info({
    event: persistedStatus ? 'draft_persisted' : 'draft_persist_skipped',
    conversationId,
    status: persistedStatus ?? update.status,
    latencyMs,
    ...(isRegenerate ? { triggerType: 'regenerate' as const } : {}),
  })

  // 005: after a successful regenerate, if a newer inbound arrived during this
  // job, self-enqueue a normal auto-batch so the final draft still reflects the
  // latest customer message. Skip if regen failed (operator will retry) or no
  // newer inbound exists.
  //
  // 005 follow-up fix: when the operator supplied a one-off instruction, do NOT
  // self-enqueue. That auto-batch job carries no instruction, so it would
  // silently overwrite the draft the operator just deliberately shaped — the
  // exact "my instruction had no effect" symptom. The instruction is one-off and
  // never persisted, so it cannot be propagated to the follow-up; the operator
  // regenerates again if they want the newer message covered.
  const hadInstruction = !!instruction && instruction.trim() !== ''
  if (isRegenerate && hadInstruction && update.status === 'ready' && 'body' in update) {
    console.info({
      event: 'draft_regenerate_followup_skipped_instruction',
      conversationId,
    })
  }
  if (isRegenerate && !hadInstruction && update.status === 'ready' && 'body' in update) {
    try {
      const [latestNow] = await dbAdmin
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, conversationId),
            eq(messages.direction, 'inbound'),
            eq(messages.messageType, 'text'),
          ),
        )
        .orderBy(desc(messages.timestamp), desc(messages.id))
        .limit(1)

      if (latestNow && latestNow.id !== latestInboundIdAtStart) {
        await enqueueAutoBatchFollowup({
          conversationId,
          triggerMessageId: latestNow.id,
          delaySeconds: DRAFT_DEBOUNCE_SECONDS,
        })
        console.info({
          event: 'draft_regenerate_followup_enqueued',
          conversationId,
          triggerMessageId: latestNow.id,
        })
      }
    } catch (err) {
      // Follow-up enqueue failure must not affect the regenerate result.
      console.error({
        event: 'draft_regenerate_followup_failed',
        conversationId,
        error: String(err),
      })
    }
  }
}


async function processRecord(record: SQSRecord): Promise<void> {
  let parsed: unknown
  try {
    parsed = JSON.parse(record.body)
  } catch {
    console.error({ event: 'sqs_parse_error', rawBody: record.body })
    return
  }

  // Dispatch on jobType (default 'draft' for backward compat)
  const jobType =
    parsed !== null && typeof parsed === 'object' && 'jobType' in parsed
      ? (parsed as { jobType?: string }).jobType
      : 'draft'

  if (jobType === 'summary') {
    await processSummaryJob(parsed)
    return
  }

  // 008: 1-based delivery attempt. Missing/invalid attribute counts as the
  // first receive (rethrow path) so we never write a premature terminal state.
  const receiveCount = Number.parseInt(record.attributes?.ApproximateReceiveCount ?? '', 10) || 1
  const sentMs = Number(record.attributes?.SentTimestamp)
  const enqueuedAt = sentMs > 0 ? new Date(sentMs) : undefined

  // Draft job (conversation-scoped)
  const draftResult = DRAFT_BODY_SCHEMA.safeParse(parsed)
  if (draftResult.success) {
    await processDraftJob({
      conversationId: draftResult.data.conversationId,
      triggerMessageId: draftResult.data.triggerMessageId,
      triggerType: draftResult.data.triggerType,
      instruction: draftResult.data.instruction,
      draftId: draftResult.data.draftId,
      enqueuedAt,
      receiveCount,
    })
    return
  }

  // Legacy { messageId } jobs in-flight from before the conversation-scoped migration:
  // resolve the conversation and treat the message as the trigger.
  const legacy = LEGACY_DRAFT_BODY_SCHEMA.safeParse(parsed)
  if (legacy.success) {
    const [row] = await dbAdmin
      .select({ conversationId: messages.conversationId })
      .from(messages)
      .where(eq(messages.id, legacy.data.messageId))
    if (!row) {
      console.info({ event: 'message_not_found', messageId: legacy.data.messageId })
      return
    }
    await processDraftJob({
      conversationId: row.conversationId,
      triggerMessageId: legacy.data.messageId,
      receiveCount,
    })
    return
  }

  console.error({ event: 'sqs_parse_error', rawBody: record.body })
}

export const handler: SQSHandler = async (event: SQSEvent) => {
  for (const record of event.Records) {
    await processRecord(record)
  }
}

export const ciTypeErrorProbe: number = 'ci-probe'
