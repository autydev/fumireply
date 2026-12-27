// #86: 下書きの破棄は、確認してから実行する。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderRoute } from '~/test/file-route-utils'
import type { ConversationDetail } from '~/routes/(app)/threads/$id/-lib/get-conversation.fn'

vi.mock('~/routes/(app)/threads/$id/-lib/save-draft-body.fn', () => ({ saveDraftBodyFn: vi.fn() }))
vi.mock('~/routes/(app)/threads/$id/-lib/send-reply.fn', () => ({ sendReplyFn: vi.fn() }))
vi.mock('~/routes/(app)/threads/$id/-lib/dismiss-draft.fn', () => ({
  dismissDraftFn: vi.fn().mockResolvedValue({ ok: true }),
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

async function renderForm() {
  const { ReplyForm } = await import('~/routes/(app)/threads/$id/-components/ReplyForm')
  const server: { set: (next: Draft) => void } = { set: () => {} }
  function Harness() {
    const [draft, setDraft] = useState<Draft>({ body: 'AI draft', status: 'ready', error: null })
    server.set = setDraft
    return (
      <ReplyForm
        conversationId={CONV_ID}
        conversation={conversation}
        latestDraft={draft}
        latestInboundMessageId="msg-1"
        mediaUploadEnabled={false}
      />
    )
  }
  renderRoute({ path: '/threads/$id', component: Harness, initialEntries: [`/threads/${CONV_ID}`] })
  await waitFor(() => expect(screen.getByRole('textbox', { name: '返信本文' })).toHaveValue('AI draft'))
  return (next: Draft) => act(() => server.set(next))
}

const discardButton = () => screen.getByRole('button', { name: '破棄' })
const dialog = () => screen.queryByRole('alertdialog', { name: '下書きを破棄しますか？' })
const textbox = () => screen.getByRole('textbox', { name: '返信本文' })
// 中身の有無ではなく、<dialog> 要素が開いているかを見る
const isOpen = () => document.querySelector('dialog')!.open

beforeEach(() => {
  vi.clearAllMocks()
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

    expect(dismissDraftFn).toHaveBeenCalledWith({ data: { conversationId: CONV_ID } })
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

    await serverSends({ body: 'AI draft', status: 'pending', error: null })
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

    await serverSends({ body: 'edited by me', status: 'ready', error: null })

    expect(isOpen()).toBe(true)
  })
})
