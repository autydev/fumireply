// #86: 返信は 5 秒の取り消し猶予の後に送る。画面を離れるときはすぐ送る。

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

import { sendReplyFn } from '~/routes/(app)/threads/$id/-lib/send-reply.fn'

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

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

// leave() は、別の会話や画面に移って ReplyForm が消える操作
async function renderForm() {
  const { ReplyForm } = await import('~/routes/(app)/threads/$id/-components/ReplyForm')
  const { SendFailureNotice } = await import('~/routes/(app)/-components/SendFailureNotice')
  const screenControl = { leave: () => {} }
  function Harness() {
    const [shown, setShown] = useState(true)
    screenControl.leave = () => setShown(false)
    return (
      <>
        <SendFailureNotice />
        {shown && (
          <ReplyForm
            conversationId={CONV_ID}
            conversation={conversation}
            latestDraft={null}
            latestInboundMessageId="msg-1"
            mediaUploadEnabled={false}
          />
        )}
      </>
    )
  }
  renderRoute({ path: '/threads/$id', component: Harness, initialEntries: [`/threads/${CONV_ID}`] })
  await flush(50)
  return { leave: () => act(async () => screenControl.leave()) }
}

const textbox = () => screen.getByRole('textbox', { name: '返信本文' })
const sendButton = () => screen.getByRole('button', { name: '送信' })
const undoButton = () => screen.queryByRole('button', { name: '取り消す' })
const type = (value: string) => fireEvent.change(textbox(), { target: { value } })
const sent = () => vi.mocked(sendReplyFn).mock.calls.map((c) => c[0].data.body)

function setVisibility(value: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value, configurable: true })
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
}

function closingTabIsBlocked() {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.mocked(sendReplyFn).mockResolvedValue({ ok: true } as never)
})
afterEach(() => {
  setVisibility('visible')
  vi.useRealTimers()
})

describe('返信の送信の取り消し猶予', () => {
  it('5 秒後に送る。それまでは編集できない', async () => {
    await renderForm()
    type('hello')
    fireEvent.click(sendButton())

    await flush(4_900)
    expect(sent()).toEqual([])
    expect(textbox()).toBeDisabled()
    expect(sendButton()).toBeDisabled()
    expect(undoButton()).toHaveFocus()

    await flush(200)
    expect(sent()).toEqual(['hello'])
    expect(textbox()).toHaveValue('')
    expect(undoButton()).not.toBeInTheDocument()
  })

  it('取り消すと送らず、入力欄に戻る', async () => {
    await renderForm()
    type('hello')
    fireEvent.click(sendButton())
    await flush(2_000)

    fireEvent.click(undoButton()!)
    await flush(10_000)

    expect(sent()).toEqual([])
    expect(textbox()).toHaveValue('hello')
    expect(textbox()).toBeEnabled()
    expect(textbox()).toHaveFocus()
  })

  it('⌘+Enter を続けて押しても 1 回だけ送る', async () => {
    await renderForm()
    type('hello')
    fireEvent.keyDown(textbox(), { key: 'Enter', metaKey: true })
    fireEvent.keyDown(textbox(), { key: 'Enter', metaKey: true })
    await flush(6_000)

    expect(sent()).toEqual(['hello'])
  })

  it('別の画面に移ったら、すぐ送る', async () => {
    const { leave } = await renderForm()
    type('hello')
    fireEvent.click(sendButton())

    await leave()

    expect(sent()).toEqual(['hello'])
    await flush(10_000)
    expect(sent()).toEqual(['hello'])
  })

  it('画面が隠れたら (アプリの切り替えなど)、すぐ送る', async () => {
    await renderForm()
    type('hello')
    fireEvent.click(sendButton())

    setVisibility('hidden')
    await flush()

    expect(sent()).toEqual(['hello'])
  })

  it('待っている間だけ、タブを閉じる操作に警告を出す', async () => {
    await renderForm()
    expect(closingTabIsBlocked()).toBe(false)
    type('hello')
    fireEvent.click(sendButton())
    expect(closingTabIsBlocked()).toBe(true)

    await flush(6_000)
    expect(closingTabIsBlocked()).toBe(false)
  })

  it('離れた後に送信が失敗したら、画面全体で伝える', async () => {
    vi.mocked(sendReplyFn).mockRejectedValue(new Error('offline'))
    const { leave } = await renderForm()
    type('hello')
    fireEvent.click(sendButton())

    await leave()
    await flush(50)

    expect(screen.getByRole('alert')).toHaveTextContent('Alice さんへの返信を送信できませんでした')
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '閉じる' })))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('画面にいる間の失敗は、入力欄の下に出して本文を残す', async () => {
    vi.mocked(sendReplyFn).mockResolvedValue({ ok: false, error: 'meta_error' } as never)
    await renderForm()
    type('hello')
    fireEvent.click(sendButton())
    await flush(6_000)

    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(textbox()).toHaveValue('hello')
    expect(screen.queryByText(/さんへの返信を送信できませんでした/)).not.toBeInTheDocument()
  })
})
