// #123: 👍👎 は入力欄に入った下書きの版にだけ付けられる。

import { describe, expect, it, vi, beforeEach } from 'vitest'
import { useState } from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderRoute } from '~/test/file-route-utils'
import type { ConversationDetail } from '~/routes/(app)/threads/$id/-lib/get-conversation.fn'

vi.mock('~/routes/(app)/threads/$id/-lib/save-draft-body.fn', () => ({
  saveDraftBodyFn: vi.fn(),
}))
vi.mock('~/routes/(app)/threads/$id/-lib/send-reply.fn', () => ({
  sendReplyFn: vi.fn(),
}))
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

import { rateDraftFn } from '~/routes/(app)/threads/$id/-lib/draft-metric.fn'

const CONV_ID = '00000000-0000-0000-0000-000000000001'

function makeConversation(): ConversationDetail['conversation'] {
  return {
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
}

async function renderReplyForm(latestDraft: ConversationDetail['latest_draft']) {
  const { ReplyForm } = await import(
    '~/routes/(app)/threads/$id/-components/ReplyForm'
  )
  renderRoute({
    path: '/threads/$id',
    component: () => (
      <ReplyForm
        conversationId={CONV_ID}
        conversation={makeConversation()}
        latestDraft={latestDraft}
        latestInboundMessageId="msg-1"
        mediaUploadEnabled={false}
      />
    ),
    initialEntries: [`/threads/${CONV_ID}`],
  })
  await waitFor(() => {
    expect(screen.getByRole('textbox', { name: '返信本文' })).toBeInTheDocument()
  })
}

describe('ReplyForm の下書き評価', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('入力欄に入った版の ID で評価を保存する', async () => {
    const metricId = '00000000-0000-0000-0000-0000000000aa'
    await renderReplyForm({ body: 'AI draft', status: 'ready', error: null, metricId })

    fireEvent.click(screen.getByRole('button', { name: 'このドラフトは良い' }))

    expect(vi.mocked(rateDraftFn)).toHaveBeenCalledWith({
      data: { conversationId: CONV_ID, draftMetricId: metricId, rating: 1 },
    })
  })

  it('版の ID がなければ評価ボタンを出さない', async () => {
    await renderReplyForm({ body: 'AI draft', status: 'ready', error: null })

    expect(screen.queryByRole('button', { name: 'このドラフトは良い' })).not.toBeInTheDocument()
  })
  // #129
  const V1 = '00000000-0000-0000-0000-0000000000a1'
  const V2 = '00000000-0000-0000-0000-0000000000a2'
  const draft = (body: string, metricId: string) =>
    ({ body, status: 'ready', error: null, metricId }) as const

  // 新着メッセージと新しい版が届いた状態に切り替えられる ReplyForm
  async function renderWithNextDraft(first: ConversationDetail['latest_draft']) {
    const { ReplyForm } = await import('~/routes/(app)/threads/$id/-components/ReplyForm')
    function Harness() {
      const [next, setNext] = useState(false)
      return (
        <>
          <button onClick={() => setNext(true)}>新着</button>
          <ReplyForm
            conversationId={CONV_ID}
            conversation={makeConversation()}
            latestDraft={next ? draft('second draft', V2) : first}
            latestInboundMessageId={next ? 'msg-2' : 'msg-1'}
            mediaUploadEnabled={false}
          />
        </>
      )
    }
    renderRoute({
      path: '/threads/$id',
      component: Harness,
      initialEntries: [`/threads/${CONV_ID}`],
    })
    return (await screen.findByRole('textbox', { name: '返信本文' })) as HTMLTextAreaElement
  }

  it('入力中に届いた版は差し込まれず、評価の対象にもならない', async () => {
    const textbox = await renderWithNextDraft(null)
    fireEvent.change(textbox, { target: { value: 'typing' } })

    fireEvent.click(screen.getByRole('button', { name: '新着' }))

    expect(textbox.value).toBe('typing')
    expect(screen.queryByRole('button', { name: 'このドラフトは良い' })).not.toBeInTheDocument()
  })

  it('版が替わると評価の表示を引き継がない', async () => {
    const textbox = await renderWithNextDraft(draft('first draft', V1))
    fireEvent.click(screen.getByRole('button', { name: 'このドラフトは良い' }))
    fireEvent.change(textbox, { target: { value: '' } })

    fireEvent.click(screen.getByRole('button', { name: '新着' }))

    await waitFor(() => expect(textbox.value).toBe('second draft'))
    const good = screen.getByRole('button', { name: 'このドラフトは良い' })
    expect(good).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(good)
    expect(vi.mocked(rateDraftFn)).toHaveBeenLastCalledWith({
      data: { conversationId: CONV_ID, draftMetricId: V2, rating: 1 },
    })
  })
})
