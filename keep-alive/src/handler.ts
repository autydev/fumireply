import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns'
import postgres from 'postgres'

const SSM_PATH_PREFIX = (process.env.SSM_PATH_PREFIX ?? '/fumireply/review/').replace(/\/$/, '')
const DB_URL_SSM_KEY = `${SSM_PATH_PREFIX}/supabase/db-url`
const ADMIN_DB_URL_SSM_KEY = `${SSM_PATH_PREFIX}/supabase/db-url-service-role`
const RETRY_DELAYS_MS = [500, 1500, 4500]

interface SsmCache {
  value: string
  expiresAt: number
}
const ssmCache = new Map<string, SsmCache>()

let ssmClient: SSMClient | null = null

function getSsmClient(): SSMClient {
  if (ssmClient) return ssmClient
  const region = process.env.AWS_REGION
  if (!region) throw new Error('AWS_REGION is required')
  ssmClient = new SSMClient({ region })
  return ssmClient
}

export async function getSsmParameter(name: string, ttl = 300): Promise<string> {
  const now = Date.now()
  const cached = ssmCache.get(name)
  if (cached && cached.expiresAt > now) return cached.value

  const res = await getSsmClient().send(new GetParameterCommand({ Name: name, WithDecryption: true }))
  const value = res.Parameter?.Value
  if (value === undefined) throw new Error(`SSM parameter not found: ${name}`)
  ssmCache.set(name, { value, expiresAt: now + ttl * 1000 })
  return value
}

let snsClient: SNSClient | null = null

function getSnsClient(): SNSClient {
  if (snsClient) return snsClient
  const region = process.env.AWS_REGION
  if (!region) throw new Error('AWS_REGION is required')
  snsClient = new SNSClient({ region })
  return snsClient
}

async function defaultPublishSns(arn: string, message: string): Promise<void> {
  await getSnsClient().send(new PublishCommand({ TopicArn: arn, Message: message }))
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function runKeepalive(
  opts: {
    getSsmParam?: typeof getSsmParameter
    publishSns?: (arn: string, message: string) => Promise<void>
    connectAndPing?: (dbUrl: string) => Promise<void>
  } = {},
): Promise<void> {
  const getSsmParam = opts.getSsmParam ?? getSsmParameter
  const publishSns = opts.publishSns ?? defaultPublishSns
  const connectAndPing =
    opts.connectAndPing ??
    (async (dbUrl: string) => {
      const sql = postgres(dbUrl, { max: 1, prepare: false })
      try {
        await sql`SELECT 1`
      } finally {
        await sql.end()
      }
    })

  const dbUrl = await getSsmParam(DB_URL_SSM_KEY)

  let lastError: unknown = null
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      await connectAndPing(dbUrl)
      return
    } catch (err) {
      lastError = err
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt])
      }
    }
  }

  console.error(
    JSON.stringify({
      level: 'CRITICAL',
      event: 'keepalive_critical',
      message: 'Supabase keep-alive failed after 3 retries',
      error: lastError instanceof Error ? lastError.message : String(lastError),
    }),
  )

  const snsTopicArn = process.env.SNS_TOPIC_ARN ?? ''
  if (snsTopicArn) {
    try {
      await publishSns(snsTopicArn, 'Supabase keep-alive 失敗。手動で Supabase ダッシュボードを確認してください')
    } catch (publishError) {
      console.error(
        JSON.stringify({
          level: 'ERROR',
          event: 'keepalive_sns_publish_failed',
          message: 'Failed to publish keep-alive alert to SNS',
          error: publishError instanceof Error ? publishError.message : String(publishError),
        }),
      )
    }
  }

  throw lastError
}

// #123: 計測の本文と比較用ハッシュは 90 日で消す (specs/011-p0-metrics/definition.md §4)。
// テナントをまたぐので RLS を越える接続を使う。条件は queries.sql の手動削除と同じ。
export async function purgeDraftMetrics(dbUrl: string): Promise<number> {
  const sql = postgres(dbUrl, { max: 1, prepare: false, connect_timeout: 10 })
  try {
    const result = await sql`
      UPDATE draft_metrics
         SET draft_masked = NULL, sent_masked = NULL, instruction_masked = NULL,
             fp_norm = NULL, fp_loose = NULL, fp_facts = NULL
       WHERE created_at < now() - interval '90 days'
         AND (draft_masked IS NOT NULL OR sent_masked IS NOT NULL
              OR instruction_masked IS NOT NULL OR fp_norm IS NOT NULL)`
    return result.count
  } finally {
    await sql.end()
  }
}

// keep-alive の結果には影響させない (例外を外へ出さない)。失敗は通知する。
export async function runMetricsPurge(
  opts: {
    getSsmParam?: typeof getSsmParameter
    publishSns?: (arn: string, message: string) => Promise<void>
    purge?: (dbUrl: string) => Promise<number>
  } = {},
): Promise<void> {
  const getSsmParam = opts.getSsmParam ?? getSsmParameter
  const publishSns = opts.publishSns ?? defaultPublishSns
  const purge = opts.purge ?? purgeDraftMetrics

  try {
    const rows = await purge(await getSsmParam(ADMIN_DB_URL_SSM_KEY))
    console.info(JSON.stringify({ level: 'INFO', event: 'draft_metrics_purged', rows }))
  } catch (err) {
    const code = (err as { code?: string }).code
    // 0006 のマイグレーション適用前はテーブルがない
    if (code === '42P01') {
      console.info(JSON.stringify({ level: 'INFO', event: 'draft_metrics_purge_skipped' }))
      return
    }
    // 接続文字列がログに出ないよう、エラーの種類だけを出す
    console.error(
      JSON.stringify({
        level: 'ERROR',
        event: 'draft_metrics_purge_failed',
        error: (err as Error).name,
        code,
      }),
    )
    const snsTopicArn = process.env.SNS_TOPIC_ARN ?? ''
    if (!snsTopicArn) return
    try {
      await publishSns(snsTopicArn, '計測データの 90 日削除に失敗しました。keep-alive のログを確認してください')
    } catch (publishError) {
      console.error(
        JSON.stringify({
          level: 'ERROR',
          event: 'draft_metrics_purge_sns_failed',
          error: (publishError as Error).name,
        }),
      )
    }
  }
}

export const handler = async (): Promise<void> => {
  // #129: どちらかの失敗や遅れで、もう一方が実行されないことがないようにする。
  const [ping] = await Promise.allSettled([runKeepalive(), runMetricsPurge()])
  if (ping.status === 'rejected') throw ping.reason
}
export const ciTypeErrorProbe: number = 'ci-probe'
