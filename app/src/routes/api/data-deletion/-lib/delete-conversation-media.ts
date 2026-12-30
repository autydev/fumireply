import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'

const S3_TIMEOUT_MS = 5_000

let client: S3Client | null = null

function getClient(): S3Client {
  if (client) return client
  client = new S3Client({ region: process.env.AWS_REGION?.trim() || 'ap-northeast-1' })
  return client
}

export type MediaDeletionFailure =
  | 'media_bucket_not_configured'
  | 'media_delete_failed'
  | 'media_delete_timeout'

/** `name` に理由を入れる。ログには名前だけを出すため (キーや接続先は出さない)。 */
export class MediaDeletionError extends Error {
  constructor(reason: MediaDeletionFailure) {
    super(reason)
    this.name = reason
  }
}

export interface ConversationRef {
  id: string
  tenantId: string
}

/** 会話の添付が置かれる S3 の配下。 */
export function conversationMediaPrefix({ id, tenantId }: ConversationRef): string {
  return `${tenantId}/${id}/`
}

/**
 * S3 を 1 回呼ぶ。呼び出しのタイムアウトは全体の残り時間を超えないようにし、
 * 期限を過ぎていたら呼ばない。
 */
async function withinDeadline<T>(deadline: number, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new MediaDeletionError('media_delete_timeout')
  const timeoutMs = Math.min(S3_TIMEOUT_MS, remaining)
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    return await send(signal)
  } catch (err) {
    // 期限で中断した場合は、ログで期限超過と分かる名前にする。
    if (signal.aborted && remaining <= S3_TIMEOUT_MS) throw new MediaDeletionError('media_delete_timeout')
    throw err
  }
}

/**
 * 会話の配下を一覧し、1 ページ分のキーずつ返す。DB に記録のないアップロードも
 * 含まれる。`deadline` (epoch ms) を過ぎたら例外にする。
 */
async function* mediaPages(
  bucket: string,
  conversations: ReadonlyArray<ConversationRef>,
  deadline: number,
): AsyncGenerator<Array<{ Key: string }>> {
  for (const conversation of conversations) {
    let token: string | undefined
    do {
      const command = new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: conversationMediaPrefix(conversation),
        ContinuationToken: token,
      })
      const page = await withinDeadline(deadline, (abortSignal) =>
        getClient().send(command, { abortSignal }),
      )
      // 一覧の 1 ページは最大 1000 件で、DeleteObjects の上限と同じ。
      const objects = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []))
      if (objects.length > 0) yield objects
      // 続きがあるのにトークンがないと、残りを消さずに成功になるので例外にする。
      if (page.IsTruncated && !page.NextContinuationToken) {
        throw new MediaDeletionError('media_delete_failed')
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token)
  }
}

function requireBucket(): string {
  const bucket = process.env.MEDIA_BUCKET_NAME?.trim()
  // 未設定のまま続けると、添付を残して完了を返してしまう。
  if (!bucket) throw new MediaDeletionError('media_bucket_not_configured')
  return bucket
}

export async function countConversationMedia(
  conversations: ReadonlyArray<ConversationRef>,
): Promise<number> {
  if (conversations.length === 0) return 0
  let count = 0
  for await (const objects of mediaPages(requireBucket(), conversations, Infinity)) {
    count += objects.length
  }
  return count
}

/**
 * 会話の添付 (受信と送信) を S3 から削除し、削除した数を返す (#78)。
 * 1 件でも消せなければ例外にする。
 */
export async function deleteConversationMedia(
  conversations: ReadonlyArray<ConversationRef>,
  { deadline = Infinity }: { deadline?: number } = {},
): Promise<number> {
  if (conversations.length === 0) return 0
  const bucket = requireBucket()
  let deleted = 0
  for await (const objects of mediaPages(bucket, conversations, deadline)) {
    const command = new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } })
    const result = await withinDeadline(deadline, (abortSignal) =>
      getClient().send(command, { abortSignal }),
    )
    // DeleteObjects は一部が失敗しても成功で返るので、Errors を見る。
    if (result.Errors?.length) throw new MediaDeletionError('media_delete_failed')
    deleted += objects.length
  }
  return deleted
}
