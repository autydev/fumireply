// @vitest-environment node
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { countConversationMedia, deleteConversationMedia } from './delete-conversation-media'

const s3 = mockClient(S3Client)
const CONVS = [
  { id: 'conv-1', tenantId: 'tenant-a' },
  { id: 'conv-2', tenantId: 'tenant-b' },
]

beforeEach(() => {
  s3.reset()
  vi.stubEnv('MEDIA_BUCKET_NAME', 'media-bucket')
  s3.on(ListObjectsV2Command).resolves({})
  s3.on(DeleteObjectsCommand).resolves({})
})

afterEach(() => vi.unstubAllEnvs())

const deletedKeys = () =>
  s3.commandCalls(DeleteObjectsCommand).flatMap((c) => c.args[0].input.Delete!.Objects!.map((o) => o.Key))

describe('deleteConversationMedia', () => {
  it('会話ごとの配下を、次のページまで一覧してすべて削除する', async () => {
    s3.on(ListObjectsV2Command, { Prefix: 'tenant-a/conv-1/' })
      .resolvesOnce({ Contents: [{ Key: 'tenant-a/conv-1/m1/0' }], IsTruncated: true, NextContinuationToken: 'next' })
      .resolvesOnce({ Contents: [{ Key: 'tenant-a/conv-1/outbound/u/0' }] })
    s3.on(ListObjectsV2Command, { Prefix: 'tenant-b/conv-2/' }).resolves({ Contents: [{ Key: 'tenant-b/conv-2/m2/0' }] })

    expect(await deleteConversationMedia(CONVS)).toBe(3)

    expect(deletedKeys()).toEqual(['tenant-a/conv-1/m1/0', 'tenant-a/conv-1/outbound/u/0', 'tenant-b/conv-2/m2/0'])
    expect(s3.commandCalls(ListObjectsV2Command)[1].args[0].input.ContinuationToken).toBe('next')
  })

  it('添付がなければ削除を呼ばない', async () => {
    expect(await deleteConversationMedia(CONVS)).toBe(0)
    expect(s3.commandCalls(DeleteObjectsCommand)).toHaveLength(0)
  })

  it('一部の削除が失敗したら例外にする', async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'k' }] })
    s3.on(DeleteObjectsCommand).resolves({ Errors: [{ Key: 'k', Code: 'AccessDenied' }] })

    await expect(deleteConversationMedia(CONVS)).rejects.toThrow('media_delete_failed')
  })

  it('一覧に失敗したら例外にする', async () => {
    s3.on(ListObjectsV2Command).rejects(new Error('AccessDenied'))

    await expect(deleteConversationMedia(CONVS)).rejects.toThrow('AccessDenied')
  })

  it('バケットが未設定なら、削除できたことにせず例外にする', async () => {
    vi.stubEnv('MEDIA_BUCKET_NAME', '')

    await expect(deleteConversationMedia(CONVS)).rejects.toMatchObject({ name: 'media_bucket_not_configured' })
    expect(s3.calls()).toHaveLength(0)
  })

  it('期限を過ぎたら、次の一覧を呼ばずに例外にする', async () => {
    await expect(deleteConversationMedia(CONVS, { deadline: Date.now() })).rejects.toMatchObject({
      name: 'media_delete_timeout',
    })
    expect(s3.calls()).toHaveLength(0)
  })

  it('件数の確認では削除しない', async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'k' }] })

    expect(await countConversationMedia(CONVS)).toBe(2)
    expect(s3.commandCalls(DeleteObjectsCommand)).toHaveLength(0)
  })

  it('続きがあるのにトークンがなければ、成功にしない', async () => {
    s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'k' }], IsTruncated: true })

    await expect(deleteConversationMedia(CONVS)).rejects.toThrow('media_delete_failed')
  })
})

// 全体の期限 (Lambda の 30 秒より前) を、呼び出しの途中でも超えない
describe('deleteConversationMedia の期限', () => {
  const ONE = [CONVS[0]]

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_000)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('一覧の間に期限を過ぎたら、削除を呼ばない', async () => {
    s3.on(ListObjectsV2Command).callsFake(() => {
      vi.setSystemTime(30_000)
      return { Contents: [{ Key: 'k' }] }
    })

    await expect(deleteConversationMedia(ONE, { deadline: 21_000 })).rejects.toThrow('media_delete_timeout')

    expect(s3.commandCalls(DeleteObjectsCommand)).toHaveLength(0)
  })

  it('呼び出しのタイムアウトは、残り時間と 5 秒の短い方にする', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    s3.on(ListObjectsV2Command).callsFake(() => {
      vi.setSystemTime(1_700)
      return { Contents: [{ Key: 'k' }] }
    })

    await deleteConversationMedia(ONE, { deadline: 2_200 })
    await deleteConversationMedia(ONE)

    expect(timeout.mock.calls).toEqual([[1_200], [500], [5_000], [5_000]])
  })

  it('期限で中断した呼び出しは、期限超過として記録できる名前にする', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
    s3.on(ListObjectsV2Command).rejects(new Error('Request aborted'))

    await expect(deleteConversationMedia(ONE, { deadline: 2_000 })).rejects.toThrow('media_delete_timeout')
    // 残りがちょうど 5 秒の場合も、期限による中断として扱う
    await expect(deleteConversationMedia(ONE, { deadline: 6_000 })).rejects.toThrow('media_delete_timeout')
    await expect(deleteConversationMedia(ONE)).rejects.toThrow('Request aborted')
  })
})
