// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { runDeletion, type DeletionStore } from './delete-user-data-cli'

const CONV = 'bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb'
const TARGETS = [{ id: CONV, tenantId: 'tenant-a' }]

function setup(overrides: Partial<DeletionStore> = {}, answer = CONV) {
  const lines: string[] = []
  const store: DeletionStore = {
    findPsid: vi.fn().mockResolvedValue('secret-psid'),
    listConversations: vi.fn().mockResolvedValue(TARGETS),
    countMessages: vi.fn().mockResolvedValue(3),
    countMedia: vi.fn().mockResolvedValue(2),
    remove: vi.fn().mockResolvedValue({ confirmationCode: 'code-1', conversationCount: 1 }),
    ...overrides,
  }
  const ask = vi.fn().mockResolvedValue(answer)
  const run = (...args: string[]) => runDeletion(args, store, { print: (l) => lines.push(l), ask })
  return { lines, store, ask, run }
}

describe('手動削除の CLI', () => {
  it('--execute がなければ、件数を表示するだけで削除しない', async () => {
    const { run, store, ask, lines } = setup()

    expect(await run('--conversation', CONV)).toBe(0)

    expect(lines).toEqual(expect.arrayContaining(['対象の会話: 1 件', 'メッセージ: 3 件', '添付ファイル: 2 件']))
    expect(store.remove).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
  })

  it('入力した会話 ID が一致しなければ削除しない', async () => {
    const { run, store } = setup({}, 'cccccccc-cccc-4ccc-9ccc-cccccccccccc')

    expect(await run('--conversation', CONV, '--execute')).toBe(1)

    expect(store.remove).not.toHaveBeenCalled()
  })

  it('会話 ID が一致すれば削除し、確認コードを表示する。PSID は出さない', async () => {
    const { run, store, lines } = setup()

    expect(await run('--conversation', CONV, '--execute')).toBe(0)

    expect(store.remove).toHaveBeenCalledWith('secret-psid')
    expect(lines).toContain('確認コード: code-1')
    expect(lines.join('\n')).not.toContain('secret-psid')
  })

  it.each([
    ['会話がない', { findPsid: vi.fn().mockResolvedValue(null) }],
    ['対象の一覧が空', { listConversations: vi.fn().mockResolvedValue([]) }],
    [
      '削除した件数が 0',
      { remove: vi.fn().mockResolvedValue({ confirmationCode: 'c', conversationCount: 0 }) },
    ],
  ])('%s なら、0 件と伝えて異常終了する', async (_name, overrides) => {
    const { run, lines } = setup(overrides)

    expect(await run('--conversation', CONV, '--execute')).toBe(1)

    expect(lines).toContain('対象は 0 件です。何も削除していません。')
    expect(lines.join('\n')).not.toContain('削除しました')
  })

  it('会話 ID の形でなければ、使い方を表示して何も読まない', async () => {
    const { run, store } = setup()

    expect(await run('--conversation', 'abc')).toBe(1)

    expect(store.findPsid).not.toHaveBeenCalled()
  })
})
