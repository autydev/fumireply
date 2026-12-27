// #86: 下書きの破棄は、確認してから実行する。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderRoute } from '~/test/file-route-utils'
import type { ConversationDetail } from '~/routes/(app)/threads/$id/-lib/get-conversation.fn'

vi.mock('~/routes/(app)/threads/$id/-lib/save-draft-body.fn', () => ({ saveDraftBodyFn: vi.fn() }))
vi.mock('~/routes/(app)/threads/$id/-lib/send-reply.fn', () => ({ sendReplyFn: vi.fn() }))
vi.mock('~/routes/(app)/threads/$id/-lib/dismiss-draft.fn', () => ({
  dismissDraftFn: vi.fn(),
}))
vi.mock('~/routes/(app)/threads/$id/-lib/regenerate-draft.fn', () => ({
  regenerateDraftFn: vi.fn(),
}))
vi.mock('~/routes/(app)/threads/$id/-lib/get-draft-status.fn', () => ({
  getDraftStatusFn: vi.fn(),
}))
vi.mock('~/routes/(app)/threads/$id/-lib/draft-metric.fn', () => ({
  markDraftPresentedFn: vi.fn(),
  rateDraftFn: vi.fn(),
}))

import { saveDraftBodyFn } from '~/routes/(app)/threads/$id/-lib/save-draft-body.fn'
import { dismissDraftFn } from '~/routes/(app)/threads/$id/-lib/dismiss-draft.fn'

const CONV_ID = '00000000-0000-0000-0000-000000000001'
const conversation: ConversationDetail['conversation'] = {
  id: CONV_ID,
  customer_psid: 'psid-1',
  customer_name: 'Alice',
  last_inbound_at: '2026-04-30T23:00:00.000Z',
  within_24h_window: true,
  hours_remaining_in_window: 23,
  summary: null,
  last_summarized_at: null,
  tone_preset: null,
  custom_prompt: null,
  note: null,
}

type Draft = ConversationDetail['latest_draft']

const shownDraft: Draft = {
  body: 'AI draft',
  status: 'ready',
  error: null,
  draftId: 'd1',
  version: '100:5',
}

async function renderForm(initial: Draft = shownDraft) {
  const { ReplyForm } = await import('~/routes/(app)/threads/$id/-components/ReplyForm')
  const server: { set: (next: Draft) => void } = { set: () => {} }
  let inbound: (id: string) => void = () => {}
  function Harness() {
    const [draft, setDraft] = useState<Draft>(initial)
    const [inboundId, setInboundId] = useState('msg-1')
    server.set = setDraft
    inbound = setInboundId
    return (
      <ReplyForm
        conversationId={CONV_ID}
        conversation={conversation}
        latestDraft={draft}
        latestInboundMessageId={inboundId}
        mediaUploadEnabled={false}
      />
    )
  }
  renderRoute({ path: '/threads/$id', component: Harness, initialEntries: [`/threads/${CONV_ID}`] })
  // failed の下書きは入力欄に入らない
  const filled = initial?.status === 'ready' ? initial.body : ''
  await waitFor(() => expect(screen.getByRole('textbox', { name: '返信本文' })).toHaveValue(filled))
  return Object.assign((next: Draft) => act(() => server.set(next)), {
    newInbound: () => act(() => inbound('msg-2')),
  })
}

const discardButton = () => screen.getByRole('button', { name: '破棄' })
const dialog = () => screen.queryByRole('alertdialog', { name: '下書きを破棄しますか？' })
const textbox = () => screen.getByRole('textbox', { name: '返信本文' })
// 中身の有無ではなく、<dialog> 要素が開いているかを見る
const isOpen = () => document.querySelector('dialog')!.open

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(dismissDraftFn).mockResolvedValue({ ok: true, dismissed: true })
  // jsdom は <dialog> の開閉を実装していない
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
})

describe('下書き破棄の確認', () => {
  it('確認するまで破棄しない。初期フォーカスはキャンセル', async () => {
    await renderForm()
    fireEvent.click(discardButton())

    expect(dialog()).toHaveAccessibleDescription('入力欄の内容も消えます。元に戻せません。')
    expect(screen.getByRole('button', { name: 'キャンセル' })).toHaveFocus()
    expect(dismissDraftFn).not.toHaveBeenCalled()
    expect(textbox()).toHaveValue('AI draft')
  })

  it('確認すると破棄する', async () => {
    await renderForm()
    fireEvent.click(discardButton())
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '破棄する' })))

    expect(dismissDraftFn).toHaveBeenCalledWith({
      data: { conversationId: CONV_ID, shown: { draftId: 'd1', status: 'ready', version: '100:5' } },
    })
    expect(textbox()).toHaveValue('')
    expect(isOpen()).toBe(false)
  })

  it('キャンセルと Esc では何も消えない', async () => {
    await renderForm()
    fireEvent.click(discardButton())
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(isOpen()).toBe(false)

    fireEvent.click(discardButton())
    // Esc: ブラウザが先に閉じてから close イベントを出す
    act(() => {
      const element = document.querySelector('dialog')!
      element.open = false
      element.dispatchEvent(new Event('close'))
    })
    expect(isOpen()).toBe(false)

    expect(dismissDraftFn).not.toHaveBeenCalled()
    expect(textbox()).toHaveValue('AI draft')
  })

  it('開いている間に新しい生成が始まったら閉じる', async () => {
    const serverSends = await renderForm()
    fireEvent.click(discardButton())

    await serverSends({ ...shownDraft, status: 'pending' })
    expect(isOpen()).toBe(false)

    await serverSends({ body: 'newer draft', status: 'ready', error: null })
    expect(isOpen()).toBe(false)
    expect(dismissDraftFn).not.toHaveBeenCalled()
  })
  it('読み込みの合間に新しい版が ready で届いたら閉じる', async () => {
    const serverSends = await renderForm()
    fireEvent.click(discardButton())

    await serverSends({ body: 'newer draft', status: 'ready', error: null, metricId: 'm2' })

    expect(isOpen()).toBe(false)
    expect(dismissDraftFn).not.toHaveBeenCalled()
  })

  it('版の ID がなくても、本文が別のものに替わったら閉じる', async () => {
    const serverSends = await renderForm()
    fireEvent.click(discardButton())

    await serverSends({ body: 'newer draft', status: 'ready', error: null })

    expect(isOpen()).toBe(false)
  })

  it('自分の編集が自動保存されて本文が届いても、閉じない', async () => {
    const serverSends = await renderForm()
    fireEvent.change(textbox(), { target: { value: 'edited by me' } })
    fireEvent.click(discardButton())

    await serverSends({ ...shownDraft, body: 'edited by me' })

    expect(isOpen()).toBe(true)
  })
  it.each([
    ['ready', 'failed'],
    ['failed', 'ready'],
  ] as const)('%s から %s に直接変わったら閉じる', async (from, to) => {
    const serverSends = await renderForm({ ...shownDraft, status: from })
    fireEvent.click(discardButton())
    expect(isOpen()).toBe(true)

    await serverSends({ ...shownDraft, status: to })

    expect(isOpen()).toBe(false)
  })

  it('新しい受信があったら閉じて、理由を伝え、入力欄にフォーカスを移す', async () => {
    const serverSends = await renderForm()
    fireEvent.click(discardButton())

    await serverSends.newInbound()

    expect(isOpen()).toBe(false)
    expect(screen.getByText('下書きが更新されたため、確認を閉じました。')).toBeInTheDocument()
    expect(textbox()).toHaveFocus()
  })

  it('サーバーに新しい下書きがあれば消さずに、読み込んで表示する', async () => {
    vi.mocked(dismissDraftFn).mockResolvedValue({ ok: true, dismissed: false })
    const serverSends = await renderForm()
    fireEvent.click(discardButton())
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '破棄する' })))

    expect(textbox()).toHaveValue('AI draft')
    expect(screen.getByRole('alert')).toHaveTextContent('破棄しませんでした')

    await serverSends({ ...shownDraft, body: 'newer draft', version: '200:9' })
    expect(textbox()).toHaveValue('newer draft')
  })

  it('破棄に失敗したら伝えて、本文を残す', async () => {
    vi.mocked(dismissDraftFn).mockRejectedValue(new Error('offline'))
    await renderForm()
    fireEvent.click(discardButton())
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '破棄する' })))

    expect(screen.getByRole('alert')).toHaveTextContent('下書きを破棄できませんでした')
    expect(textbox()).toHaveValue('AI draft')
    expect(textbox()).toBeEnabled()
  })
  async function confirmDiscard() {
    fireEvent.click(discardButton())
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '破棄する' })))
  }
  const newer: Draft = { ...shownDraft, body: 'newer draft', version: '200:9' }

  it('応答より先に新しい下書きが届いていても、反映する', async () => {
    let respond: () => void = () => {}
    vi.mocked(dismissDraftFn).mockImplementation(
      () => new Promise((r) => (respond = () => r({ ok: true, dismissed: false }))) as never,
    )
    const serverSends = await renderForm()
    await confirmDiscard()
    await serverSends(newer)

    await act(async () => respond())

    expect(textbox()).toHaveValue('newer draft')
    expect(screen.getByRole('alert')).toHaveTextContent('破棄しませんでした')
  })

  it('編集していたら置き換えず、保存せずに選べるようにする', async () => {
    vi.mocked(dismissDraftFn).mockResolvedValue({ ok: true, dismissed: false })
    const serverSends = await renderForm()
    fireEvent.change(textbox(), { target: { value: 'edited by me' } })
    await confirmDiscard()
    vi.mocked(saveDraftBodyFn).mockClear()
    await serverSends(newer)
    fireEvent.change(textbox(), { target: { value: 'edited more' } })
    await act(async () => new Promise((r) => setTimeout(r, 800)))

    expect(textbox()).toHaveValue('edited more')
    expect(saveDraftBodyFn).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '入力欄を置き換える' }))
    expect(textbox()).toHaveValue('newer draft')
  })

  it('破棄の応答を待つ間は、操作できない。終わったら入力欄にフォーカスを移す', async () => {
    let respond: () => void = () => {}
    vi.mocked(dismissDraftFn).mockImplementation(
      () => new Promise((r) => (respond = () => r({ ok: true, dismissed: true }))) as never,
    )
    await renderForm()
    await confirmDiscard()
    expect(discardButton()).toBeDisabled()
    expect(textbox()).toBeDisabled()

    await act(async () => respond())

    expect(textbox()).toHaveValue('')
    expect(textbox()).toHaveFocus()
  })
})
