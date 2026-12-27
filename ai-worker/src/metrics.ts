import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { fingerprint, maskText, MASKING_VERSION, promptVersion, sha256 } from '../../shared/metrics'
import { aiDrafts, draftMetrics } from './db/schema'
import type { TenantTx } from './db/with-tenant'
import { BASE_SYSTEM_PROMPT, LANGUAGE_DIRECTIVE } from './prompt'

export interface DraftMetricInput {
  tenantId: string
  conversationId: string
  /** 本文を書き込んだ下書き */
  draftId: string
  isRegenerate: boolean
  instruction?: string
  customerName: string | null
  draftBody: string
  model: string
  promptTokens: number
  completionTokens: number
  latencyMs: number
  pagePrompt: string | null
  priceGuide: string | null
  priceGuideDataAsOf: string | null
  priceGuideDataAsOfSource: string | null
  tonePreset: string | null
  customerPrompt: string | null
  summaryUsed: boolean
  unansweredMessageIds: string[]
  historyMessageIds: string[]
}

// #116: 生成した版ごとに 1 行。本文はマスキングしてから書く。例外は外へ出さない。
// 呼び出し元のトランザクション内で savepoint を使うので、失敗しても下書きの更新は残る。
export async function recordDraftMetric(outer: TenantTx, input: DraftMetricInput): Promise<void> {
  const { tenantId, conversationId } = input
  try {
    await outer.transaction(async (tx) => {
      await tx
        .update(draftMetrics)
        .set({ outcome: 'superseded', outcomeAt: new Date() })
        .where(and(eq(draftMetrics.conversationId, conversationId), isNull(draftMetrics.outcome)))

      const fp = fingerprint(input.draftBody)
      await tx.insert(draftMetrics).values({
        // now() はトランザクション開始時刻なので、並行ジョブでは書いた順と逆になりうる
        createdAt: sql`clock_timestamp()`,
        tenantId,
        conversationId,
        draftId: input.draftId,
        triggerType: input.isRegenerate ? 'regenerate' : 'auto',
        model: input.model,
        promptVersion: promptVersion(BASE_SYSTEM_PROMPT, LANGUAGE_DIRECTIVE),
        priceGuideDataAsOf: input.priceGuideDataAsOf,
        priceGuideDataAsOfSource: input.priceGuideDataAsOfSource,
        priceGuideHash: input.priceGuide ? sha256(input.priceGuide) : null,
        settingsHash: sha256(
          JSON.stringify([input.pagePrompt, input.tonePreset, input.customerPrompt]),
        ),
        maskingVersion: MASKING_VERSION,
        unansweredMessageIds: input.unansweredMessageIds,
        historyMessageIds: input.historyMessageIds,
        summaryUsed: input.summaryUsed,
        promptTokens: input.promptTokens,
        completionTokens: input.completionTokens,
        latencyMs: input.latencyMs,
        instructionMasked: input.instruction?.trim()
          ? maskText(input.instruction, input.customerName)
          : null,
        draftMasked: maskText(input.draftBody, input.customerName),
        fpNorm: fp.norm,
        fpLoose: fp.loose,
        fpFacts: fp.facts,
      })
    })
  } catch (err) {
    // 本文やパラメータがログに出ないよう、エラーの種類だけを出す。
    console.error({
      event: 'draft_metric_record_failed',
      conversationId,
      error: (err as Error).name,
      code: (err as { code?: string }).code,
    })
  }
  // #127: savepoint の巻き戻し自体が失敗すると外側は中断状態になり、COMMIT はエラーなしで
  // ロールバックになる。ここで問い合わせて失敗させ、SQS の再試行に回す。
  await outer.execute(sql`select 1`)
}

// #129: 返信対象がなく下書きを破棄したときも、送れなくなった版の比較用ハッシュを消す。対象は
// app の clearDeadHashes と同じ。0006 適用前でも破棄は残るように、savepoint の中で行う。
export async function clearDeadHashes(outer: TenantTx, conversationId: string): Promise<void> {
  try {
    await outer.transaction(async (tx) => {
      const dismissed = tx
        .select({ id: aiDrafts.id })
        .from(aiDrafts)
        .where(and(eq(aiDrafts.conversationId, conversationId), eq(aiDrafts.status, 'dismissed')))
      await tx
        .update(draftMetrics)
        .set({ fpNorm: null, fpLoose: null, fpFacts: null })
        .where(
          and(
            eq(draftMetrics.conversationId, conversationId),
            or(
              eq(draftMetrics.outcome, 'superseded'),
              and(isNull(draftMetrics.outcome), inArray(draftMetrics.draftId, dismissed)),
            ),
          ),
        )
    })
  } catch (err) {
    console.error({
      event: 'draft_metric_hash_cleanup_failed',
      conversationId,
      error: (err as Error).name,
      code: (err as { code?: string }).code,
    })
  }
  await outer.execute(sql`select 1`)
}
