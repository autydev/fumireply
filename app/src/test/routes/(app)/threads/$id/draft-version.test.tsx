// #140: 自動保存は、入力欄の内容がもとにしている下書きの版にだけ書く。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderRoute } from '~/test/file-route-utils'
import type { ConversationDetail } from '~/routes/(app)/threads/$id/-lib/get-conversation.fn'

vi.mock('~/routes/(app)/threads/$id/-lib/save-draft-body.fn', () => ({ saveDraftBodyFn: vi.fn() }))
vi.mock('~/routes/(app)/threads/$id/-lib/send-reply.fn', () => ({ sendReplyFn: vi.fn() }))
vi.mock('~/routes/(app)/threads/$id/-lib/dismiss-draft.fn', () => ({ dismissDraftFn: vi.fn() }))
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
import { sendReplyFn } from '~/routes/(app)/threads/$id/-lib/send-reply.fn'
import { regenerateDraftFn } from '~/routes/(app)/threads/$id/-lib/regenerate-draft.fn'
import { getDraftStatusFn } from '~/routes/(app)/threads/$id/-lib/get-draft-status.fn'
import { beginSend, finishSend, resetOutbox } from '~/routes/(app)/-components/outbox'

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
type Server = { draft: Draft; inboundId: string }

const version = (v: string, body: string): Draft => ({
  body,
  status: 'ready',
  error: null,
  draftId: 'd1',
  version: v,
})
const expectedSave = (body: string, v: string) => ({
  data: { conversationId: CONV_ID, body, expected: { draftId: 'd1', version: v } },
})

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function renderForm(draft: Draft) {
  const { ReplyForm } = await import('~/routes/(app)/threads/$id/-components/ReplyForm')
  let send: (next: Server) => void = () => {}
  function Harness() {
    const [server, setServer] = useState<Server>({ draft, inboundId: 'msg-1' })
    send = setServer
    return (
      <ReplyForm
        conversationId={CONV_ID}
        conversation={conversation}
        latestDraft={server.draft}
        latestInboundMessageId={server.inboundId}
        mediaUploadEnabled={false}
      />
    )
  }
  renderRoute({ path: '/threads/$id', component: Harness, initialEntries: [`/threads/${CONV_ID}`] })
  await flush(50)
  return (next: Draft, inboundId = 'msg-1') => act(async () => send({ draft: next, inboundId }))
}

const textbox = () => screen.getByRole('textbox', { name: '返信本文' })
const type = (value: string) => fireEvent.change(textbox(), { target: { value } })
const replaceButton = () => screen.queryByRole('button', { name: '入力欄を置き換える' })

async function regenerateAndTimeOut(serverSends: (next: Draft) => Promise<void>) {
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '再生成' })))
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '実行' })))
  await serverSends({ ...version('v1', 'previous')!, status: 'pending' })
  await flush(96_000)
}

beforeEach(() => {
  vi.clearAllMocks()
  resetOutbox()
  vi.useFakeTimers()
  vi.mocked(getDraftStatusFn).mockResolvedValue({ status: 'pending', body: null, error: null })
  vi.mocked(regenerateDraftFn).mockResolvedValue({ ok: true })
  vi.mocked(saveDraftBodyFn).mockResolvedValue({ ok: true, saved: true })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('下書きの版と自動保存', () => {
  it('保存を予約した後に新しい版が届いたら、書かずに保持する', async () => {
    const serverSends = await renderForm(version('v1', 'first'))
    type('my edit')
    await serverSends(version('v2', 'second'))
    await flush(1_000)

    expect(textbox()).toHaveValue('my edit')
    expect(saveDraftBodyFn).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '入力中の内容を残す' }))
    await flush(1_000)
    expect(saveDraftBodyFn).toHaveBeenLastCalledWith(expectedSave('my edit', 'v2'))
  })

  it('手を加えていない下書きは、新しい版に置き換える', async () => {
    const serverSends = await renderForm(version('v1', 'first'))
    await serverSends(version('v2', 'second'))
    expect(textbox()).toHaveValue('second')

    type('second, edited')
    await flush(1_000)
    expect(saveDraftBodyFn).toHaveBeenLastCalledWith(expectedSave('second, edited', 'v2'))
  })

  it('新しい受信があっても版が同じなら、編集中の内容を保存する', async () => {
    const serverSends = await renderForm(version('v1', 'first'))
    type('my edit')
    await serverSends(version('v1', 'first'), 'msg-2')
    await flush(1_000)

    expect(replaceButton()).not.toBeInTheDocument()
    expect(saveDraftBodyFn).toHaveBeenLastCalledWith(expectedSave('my edit', 'v1'))
  })

  it('計測の版がある下書きは、その版も送る', async () => {
    await renderForm({ ...version('v1', 'first')!, metricId: 'm1' })
    type('my edit')
    await flush(1_000)

    expect(saveDraftBodyFn).toHaveBeenLastCalledWith({
      data: {
        conversationId: CONV_ID,
        body: 'my edit',
        expected: { draftId: 'd1', version: 'v1', metricId: 'm1' },
      },
    })
  })

  it('版が分からない下書きには保存しない', async () => {
    await renderForm({ body: 'first', status: 'ready', error: null })
    type('my edit')
    await flush(1_000)

    expect(saveDraftBodyFn).not.toHaveBeenCalled()
    expect(screen.queryByText('保存済み')).not.toBeInTheDocument()
    // #141: 保存されないことが画面で分かる
    expect(screen.getByText('この内容は自動保存されません。')).toBeInTheDocument()
  })

  it('版のない下書きを選んで編集したら、自動保存されないと表示する', async () => {
    const serverSends = await renderForm(version('v1', 'first'))
    type('my edit')
    await serverSends({ body: 'second', status: 'ready', error: null })
    fireEvent.click(replaceButton()!)
    expect(textbox()).toHaveValue('second')

    type('second, edited')
    await flush(1_000)

    expect(saveDraftBodyFn).not.toHaveBeenCalled()
    expect(screen.getByText('この内容は自動保存されません。')).toBeInTheDocument()
  })

  it('ポーリングで届いた下書きの版で保存する', async () => {
    vi.mocked(getDraftStatusFn).mockResolvedValue({
      status: 'ready',
      body: 'polled',
      error: null,
      draftId: 'd1',
      version: 'v9',
    })
    await renderForm({ body: '', status: 'pending', error: null, draftId: 'd1', version: ':' })
    await flush(3_500)
    type('polled, edited')
    await flush(1_000)

    expect(saveDraftBodyFn).toHaveBeenLastCalledWith(expectedSave('polled, edited', 'v9'))
  })

  it('送信を待つ間に遅れた下書きが届いても、入力欄を置き換えない', async () => {
    const serverSends = await renderForm(version('v1', 'previous'))
    await regenerateAndTimeOut(serverSends)
    fireEvent.click(screen.getByRole('button', { name: '送信' }))

    await serverSends(version('v2', 'regenerated'))
    expect(textbox()).toHaveValue('previous')

    fireEvent.click(screen.getByRole('button', { name: '取り消す' }))
    expect(replaceButton()).toBeInTheDocument()
    expect(sendReplyFn).not.toHaveBeenCalled()
  })

  it('下書きがなくなったら、後の下書きに古い基準を使わない', async () => {
    const serverSends = await renderForm(version('v1', 'previous'))
    await regenerateAndTimeOut(serverSends)
    await serverSends(null)
    await serverSends({ ...version('v2', 'unrelated')!, error: 'x' }, 'msg-2')

    expect(screen.queryByText(/再生成に失敗しました/)).not.toBeInTheDocument()
  })

  it('送信中の会話に戻って送信に失敗したら、見ていない下書きを選べる', async () => {
    beginSend({
      conversationId: CONV_ID,
      customerName: 'Alice',
      body: 'sent text',
      draftBody: 'previous',
      inboundId: 'msg-1',
      attachment: null,
    })
    await renderForm(version('v2', 'unseen'))
    await act(async () => finishSend(CONV_ID, { status: 'failed', message: 'failed' }))

    type('sent text, edited')
    await flush(1_000)
    expect(saveDraftBodyFn).not.toHaveBeenCalled()
    fireEvent.click(replaceButton()!)
    expect(textbox()).toHaveValue('unseen')
  })
})
