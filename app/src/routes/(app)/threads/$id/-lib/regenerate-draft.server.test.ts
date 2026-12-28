import { describe, expect, it, vi } from 'vitest'
import type { TenantTx } from '~/server/db/with-tenant'
import { markDraftForRegenerate } from './regenerate-draft.server'

function fakeTx(activeRows: { id: string }[], failedRows: { id: string }[] = []) {
  const set = vi.fn()
  let updates = 0
  const tx = {
    update: () => ({
      set: (values: unknown) => {
        set(values)
        const rows = updates++ === 0 ? activeRows : failedRows
        return { where: () => ({ returning: async () => rows }) }
      },
    }),
    select: () => ({
      from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => failedRows }) }) }),
    }),
  }
  return { tx: tx as unknown as TenantTx, set }
}

// #85: ai-worker は model が空の pending を「再生成中」とみなすので、必ず空にする
describe('markDraftForRegenerate', () => {
  it('有効な下書きを pending に戻し、model を空にする', async () => {
    const { tx, set } = fakeTx([{ id: 'd1' }])
    expect(await markDraftForRegenerate(tx, 'c1')).toBe('d1')
    expect(set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'pending', model: null, error: null }),
    )
  })

  it('失敗した下書きを戻すときも model を空にする', async () => {
    const { tx, set } = fakeTx([], [{ id: 'd2' }])
    expect(await markDraftForRegenerate(tx, 'c1')).toBe('d2')
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({ model: null }))
  })

  it('対象がなければ null', async () => {
    expect(await markDraftForRegenerate(fakeTx([]).tx, 'c1')).toBeNull()
  })
})
