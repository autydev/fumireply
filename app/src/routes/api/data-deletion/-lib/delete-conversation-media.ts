import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'

const S3_TIMEOUT_MS = 5_000

let client: S3Client | null = null

function getClient(): S3Client {
  if (client) return client
  client = new S3Client({ region: process.env.AWS_REGION?.trim() || 'ap-northeast-1' })
  return client
}

/**
 * 会話の添付 (受信と送信) を S3 から削除し、削除した数を返す (#78)。
 *
 * キーは `{tenantId}/{conversationId}/...` なので、配下を一覧して消す。DB に
 * 記録のないアップロードも対象になる。1 件でも消せなければ例外にする。
 */
export async function deleteConversationMedia(
  conversations: ReadonlyArray<{ id: string; tenantId: string }>,
): Promise<number> {
  const bucket = process.env.MEDIA_BUCKET_NAME?.trim()
  if (!bucket) return 0

  const s3 = getClient()
  let deleted = 0
  for (const { id, tenantId } of conversations) {
    let token: string | undefined
    do {
      const page = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: `${tenantId}/${id}/`,
          ContinuationToken: token,
        }),
        { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
      )
      // 一覧の 1 ページは最大 1000 件で、DeleteObjects の上限と同じ。
      const objects = (page.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []))
      if (objects.length > 0) {
        const result = await s3.send(
          new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects, Quiet: true } }),
          { abortSignal: AbortSignal.timeout(S3_TIMEOUT_MS) },
        )
        // DeleteObjects は一部が失敗しても成功で返るので、Errors を見る。
        if (result.Errors?.length) throw new Error('media_delete_failed')
        deleted += objects.length
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token)
  }
  return deleted
}
