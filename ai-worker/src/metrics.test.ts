// #127: 計測の失敗は握りつぶすが、外側のトランザクションが壊れていたら失敗させる
import { describe, expect, it, vi } from 'vitest'
import { recordDraftMetric, type DraftMetricInput } from './metrics'
import type { TenantTx } from './db/with-tenant'

const input = { conversationId: 'c' } as DraftMetricInput

describe('recordDraftMetric', () => {
  it('savepoint の失敗は外へ出さず、外側を確認する', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const execute = vi.fn().mockResolvedValue([])
    const tx = { transaction: vi.fn().mockRejectedValue(new Error('x')), execute }

    await expect(recordDraftMetric(tx as unknown as TenantTx, input)).resolves.toBeUndefined()
    expect(execute).toHaveBeenCalledOnce()
  })

  it('外側が中断状態なら例外を出す (SQS の再試行に回す)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const tx = {
      transaction: vi.fn().mockRejectedValue(new Error('rollback to failed')),
      execute: vi.fn().mockRejectedValue(new Error('current transaction is aborted')),
    }

    await expect(recordDraftMetric(tx as unknown as TenantTx, input)).rejects.toThrow('aborted')
  })
})
