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
      if (Date.now() >= deadline) throw new MediaDeletionError('media_delete_timeout')
      const page = await getClient().send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: conversationMediaPrefix(conversation),
          ContinuationToken: token,
        }),
        { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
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
    const result = await getClient().send(
      new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } }),
      { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
    )
    // DeleteObjects は一部が失敗しても成功で返るので、Errors を見る。
    if (result.Errors?.length) throw new MediaDeletionError('media_delete_failed')
    deleted += objects.length
  }
  return deleted
}
