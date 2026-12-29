// #86: 返信は 5 秒の取り消し猶予の後に送る。画面を離れるときはすぐ送る。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderRoute } from '~/test/file-route-utils'
import type { ConversationDetail } from '~/routes/(app)/threads/$id/-lib/get-conversation.fn'

vi.mock('~/routes/(app)/threads/$id/-lib/save-draft-body.fn', () => ({ saveDraftBodyFn: vi.fn() }))
vi.mock('~/routes/(app)/threads/$id/-lib/create-upload-url.fn', () => ({
  createUploadUrlFn: vi.fn(),
}))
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
import { markDraftPresentedFn } from '~/routes/(app)/threads/$id/-lib/draft-metric.fn'
import { sendReplyFn } from '~/routes/(app)/threads/$id/-lib/send-reply.fn'
import { createUploadUrlFn } from '~/routes/(app)/threads/$id/-lib/create-upload-url.fn'
import { getDraftStatusFn } from '~/routes/(app)/threads/$id/-lib/get-draft-status.fn'
import { getEntry, resetOutbox, trackSends } from '~/routes/(app)/-components/outbox'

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

type Draft = ConversationDetail['latest_draft']
type Server = { draft: Draft; inboundId: string }

// leave() は別の会話や画面に移って ReplyForm が消える操作、back() は戻る操作
async function renderForm({ draft = null as Draft, media = false } = {}) {
  const { ReplyForm } = await import('~/routes/(app)/threads/$id/-components/ReplyForm')
  const { SendFailureNotice } = await import('~/routes/(app)/-components/SendFailureNotice')
  const screenControl = { show: (_shown: boolean) => {}, send: (_next: Server) => {} }
  function Harness() {
    const [shown, setShown] = useState(true)
    const [server, setServer] = useState<Server>({ draft, inboundId: 'msg-1' })
    screenControl.show = setShown
    screenControl.send = setServer
    return (
      <>
        <SendFailureNotice />
        {shown && (
          <ReplyForm
            conversationId={CONV_ID}
            conversation={conversation}
            latestDraft={server.draft}
            latestInboundMessageId={server.inboundId}
            mediaUploadEnabled={media}
          />
        )}
      </>
    )
  }
  renderRoute({ path: '/threads/$id', component: Harness, initialEntries: [`/threads/${CONV_ID}`] })
  await flush(50)
  return {
    leave: () => act(async () => screenControl.show(false)),
    back: () => act(async () => screenControl.show(true)),
    serverSends: (next: Server) => act(async () => screenControl.send(next)),
  }
}

// 返事を後から返す sendReplyFn
function holdSend() {
  let finish: (result: unknown) => void = () => {}
  vi.mocked(sendReplyFn).mockImplementation(
    () => new Promise((resolve) => (finish = resolve)) as never,
  )
  return (result: unknown) => act(async () => finish(result))
}

async function attachImage() {
  vi.mocked(createUploadUrlFn).mockResolvedValue({
    ok: true,
    uploadUrl: 'https://s3.test/put',
    s3Key: 'key-1',
  } as never)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }))
  URL.createObjectURL = vi.fn(() => 'blob:preview')
  URL.revokeObjectURL = vi.fn()
  const input = document.querySelector<HTMLInputElement>('input[type=file]')!
  const file = new File(['x'], 'a.png', { type: 'image/png' })
  await act(async () => fireEvent.change(input, { target: { files: [file] } }))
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
  resetOutbox()
  vi.useFakeTimers()
  vi.mocked(sendReplyFn).mockResolvedValue({ ok: true } as never)
})
afterEach(() => {
  setVisibility('visible')
  vi.useRealTimers()
  vi.unstubAllGlobals()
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
  it('送信が終わる前に戻ったら操作できず、終わったら消える (二重送信しない)', async () => {
    const finish = holdSend()
    const { leave, back } = await renderForm({
      draft: { body: 'AI draft', status: 'ready', error: null },
    })
    fireEvent.click(sendButton())
    await leave()

    await back()
    expect(textbox()).toHaveValue('AI draft')
    expect(textbox()).toBeDisabled()
    expect(screen.getByRole('button', { name: '送信中…' })).toBeDisabled()
    expect(closingTabIsBlocked()).toBe(true)

    await finish({ ok: true })
    expect(textbox()).toHaveValue('')
    expect(textbox()).toBeEnabled()
    expect(sent()).toEqual(['AI draft'])
    expect(closingTabIsBlocked()).toBe(false)
  })

  it('離れている間に送信が終わって戻っても、古い下書きは残らない', async () => {
    const { leave, back } = await renderForm({
      draft: { body: 'AI draft', status: 'ready', error: null, metricId: CONV_ID },
    })
    type('edited')
    fireEvent.click(sendButton())
    await leave()
    await flush()

    vi.mocked(markDraftPresentedFn).mockClear()
    await back()
    await flush()

    expect(textbox()).toHaveValue('')
    expect(markDraftPresentedFn).not.toHaveBeenCalled()
  })

  it('離れた後に失敗した本文は、戻ると入力欄に復元する', async () => {
    vi.mocked(sendReplyFn).mockResolvedValue({ ok: false, error: 'meta_error' } as never)
    const { leave, back } = await renderForm()
    type('手で書いた返信')
    fireEvent.click(sendButton())
    await leave()
    await flush()
    expect(screen.getByRole('alert')).toHaveTextContent('返信を送信できませんでした')

    await back()

    expect(textbox()).toHaveValue('手で書いた返信')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.queryByText(/さんへの返信/)).not.toBeInTheDocument()
  })

  it('画像だけ失敗したら、そう伝え、テキストは戻さず画像を戻す', async () => {
    vi.mocked(sendReplyFn).mockResolvedValue({
      ok: false,
      error: 'meta_error',
      parts: [
        { kind: 'text', ok: true },
        { kind: 'image', ok: false },
      ],
    } as never)
    const { leave, back } = await renderForm({ media: true })
    type('hello')
    await attachImage()
    fireEvent.click(sendButton())
    await leave()
    await flush()
    expect(screen.getByRole('alert')).toHaveTextContent('テキストは送信済み')

    await back()

    expect(textbox()).toHaveValue('')
    expect(screen.getByRole('alert')).toHaveTextContent('画像の送信に失敗しました')
    fireEvent.click(sendButton())
    await flush(6_000)
    expect(vi.mocked(sendReplyFn).mock.calls[1][0].data).toMatchObject({
      body: '',
      attachment: { s3Key: 'key-1' },
    })
  })

  it('猶予中に新しい下書きが届いても、送る内容を置き換えない', async () => {
    vi.mocked(getDraftStatusFn).mockResolvedValue({ status: 'ready', body: 'newer draft' } as never)
    await renderForm({ draft: { body: '', status: 'pending', error: null } })
    type('my reply')
    await flush(1_000)
    fireEvent.click(sendButton())
    await flush(3_000)

    expect(textbox()).toHaveValue('my reply')
    fireEvent.click(undoButton()!)
    await flush()
    expect(textbox()).toHaveValue('my reply')
    // 編集しても、サーバーの新しい下書きは上書きしない
    type('my reply, fixed')
    await flush(5_000)
    expect(saveDraftBodyFn).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '入力欄を置き換える' }))
    expect(textbox()).toHaveValue('newer draft')
  })

  it('猶予が終わって送れたら、入力欄にフォーカスを戻す', async () => {
    await renderForm()
    type('hello')
    fireEvent.keyDown(textbox(), { key: 'Enter', ctrlKey: true })
    await flush(6_000)

    expect(textbox()).toHaveFocus()
  })

  it('取り消した後は、もう一度送れる', async () => {
    await renderForm()
    type('hello')
    fireEvent.click(sendButton())
    fireEvent.click(undoButton()!)
    type('hello again')
    fireEvent.click(sendButton())
    await flush(6_000)

    expect(sent()).toEqual(['hello again'])
  })
  it('猶予中に新しい受信と下書きが届いて送れたら、新しいメッセージを知らせる', async () => {
    const { serverSends } = await renderForm()
    type('hello')
    fireEvent.click(sendButton())

    await serverSends({
      draft: { body: 'for the new message', status: 'ready', error: null },
      inboundId: 'msg-2',
    })
    expect(textbox()).toHaveValue('hello')
    await flush(6_000)

    expect(sent()).toEqual(['hello'])
    // サーバーには、届いた後ではなく、押した時点の最新受信を伝える
    expect(vi.mocked(sendReplyFn).mock.calls[0][0].data.repliedToInboundId).toBe('msg-1')
    expect(textbox()).toHaveValue('')
    expect(screen.getByText(/新しいメッセージが届きました/)).toBeInTheDocument()
    expect(screen.queryByText(/新しい下書きが届いています/)).not.toBeInTheDocument()
  })

  it('テキストだけ失敗したら、画像は戻さない (二重送信しない)', async () => {
    vi.mocked(sendReplyFn).mockResolvedValue({
      ok: false,
      error: 'meta_error',
      parts: [
        { kind: 'text', ok: false },
        { kind: 'image', ok: true },
      ],
    } as never)
    const { leave, back } = await renderForm({ media: true })
    type('hello')
    await attachImage()
    fireEvent.click(sendButton())
    await leave()
    await flush()
    expect(screen.getByRole('alert')).toHaveTextContent('画像は送信済み')

    await back()

    expect(textbox()).toHaveValue('hello')
    expect(screen.getByRole('alert')).toHaveTextContent('テキストの送信に失敗しました')
    fireEvent.click(sendButton())
    await flush(6_000)
    expect(vi.mocked(sendReplyFn).mock.calls[1][0].data).not.toHaveProperty('attachment')
  })

  it('失敗の後に戻ったとき、離れている間の新しい下書きも残す', async () => {
    vi.mocked(sendReplyFn).mockResolvedValue({ ok: false, error: 'meta_error' } as never)
    const { leave, back, serverSends } = await renderForm()
    type('unsent reply')
    fireEvent.click(sendButton())
    await leave()
    await flush()

    await serverSends({
      draft: { body: 'newer draft', status: 'ready', error: null },
      inboundId: 'msg-2',
    })
    await back()

    expect(textbox()).toHaveValue('unsent reply')
    fireEvent.click(screen.getByRole('button', { name: '入力欄を置き換える' }))
    expect(textbox()).toHaveValue('newer draft')
  })
  // 猶予中に下書き A が届いて、取り消した状態
  async function holdDraftAndUndo(version?: { draftId: string; version: string }) {
    const form = await renderForm()
    type('my reply')
    fireEvent.click(sendButton())
    await form.serverSends({
      draft: { body: 'draft A', status: 'ready', error: null, ...version },
      inboundId: 'msg-2',
    })
    fireEvent.click(undoButton()!)
    await flush()
    return form
  }
  const replaceButton = () => screen.queryByRole('button', { name: '入力欄を置き換える' })

  it('保持している間に次の下書きが届いたら、新しい方を反映する', async () => {
    const { serverSends } = await holdDraftAndUndo()
    await serverSends({
      draft: { body: 'draft B', status: 'ready', error: null },
      inboundId: 'msg-2',
    })
    expect(textbox()).toHaveValue('my reply')

    fireEvent.click(replaceButton()!)
    expect(textbox()).toHaveValue('draft B')
  })

  it('保持している間に次の受信があっても、入力中の内容を置き換えない', async () => {
    vi.mocked(getDraftStatusFn).mockResolvedValue({ status: 'ready', body: 'draft B' } as never)
    const { serverSends } = await holdDraftAndUndo()
    await serverSends({ draft: { body: '', status: 'pending', error: null }, inboundId: 'msg-3' })
    await flush(3_500)

    expect(textbox()).toHaveValue('my reply')
    fireEvent.click(replaceButton()!)
    expect(textbox()).toHaveValue('draft B')
  })

  it('入力中の内容を残すと選んだら、保存を再開する', async () => {
    vi.mocked(saveDraftBodyFn).mockResolvedValue({ ok: true, saved: true })
    await holdDraftAndUndo({ draftId: 'd1', version: 'v1' })

    fireEvent.click(screen.getByRole('button', { name: '入力中の内容を残す' }))
    await flush(1_000)

    expect(replaceButton()).not.toBeInTheDocument()
    expect(saveDraftBodyFn).toHaveBeenCalledWith({
      data: {
        conversationId: CONV_ID,
        body: 'my reply',
        expected: { draftId: 'd1', version: 'v1' },
      },
    })
  })

  it('画像だけ失敗しても、猶予中の新しい受信を知らせる', async () => {
    vi.mocked(sendReplyFn).mockResolvedValue({
      ok: false,
      error: 'meta_error',
      parts: [
        { kind: 'text', ok: true },
        { kind: 'image', ok: false },
      ],
    } as never)
    const { serverSends } = await renderForm({ media: true })
    type('hello')
    await attachImage()
    fireEvent.click(sendButton())
    await serverSends({
      draft: { body: 'for the new message', status: 'ready', error: null },
      inboundId: 'msg-2',
    })
    await flush(6_000)

    expect(textbox()).toHaveValue('')
    expect(screen.getByText(/新しいメッセージが届きました/)).toBeInTheDocument()
  })

  it('画面にいるときにテキストだけ失敗したら、画像を外して本文を残す', async () => {
    vi.mocked(sendReplyFn).mockResolvedValue({
      ok: false,
      error: 'meta_error',
      parts: [
        { kind: 'text', ok: false },
        { kind: 'image', ok: true },
      ],
    } as never)
    await renderForm({ media: true })
    type('hello')
    await attachImage()
    fireEvent.click(sendButton())
    await flush(6_000)

    expect(textbox()).toHaveValue('hello')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('画像は送信済み')
  })

  it('送信済みの記録は 30 分で消える', async () => {
    const { leave } = await renderForm()
    type('hello')
    fireEvent.click(sendButton())
    await leave()
    await flush()
    expect(getEntry(CONV_ID)?.status).toBe('sent')

    await flush(30 * 60_000)
    expect(getEntry(CONV_ID)).toBeUndefined()
  })
  it.each([
    ['下書きがなくなる', [null]],
    ['次の生成が失敗する', [
      { body: '', status: 'pending', error: null },
      { body: '', status: 'failed', error: 'server_error' },
    ]],
  ] as [string, Draft[]][])('%s場合も、保持した下書きは残る', async (_name, drafts) => {
    const { serverSends } = await holdDraftAndUndo()
    for (const draft of drafts) await serverSends({ draft, inboundId: 'msg-2' })

    expect(textbox()).toHaveValue('my reply')
    // 選ぶまで、再生成と再試行は出さない
    expect(screen.queryByRole('button', { name: '下書きを再生成する' })).not.toBeInTheDocument()
    fireEvent.click(replaceButton()!)
    expect(textbox()).toHaveValue('draft A')
  })

  it('保持している下書きの冒頭を表示する。同じ本文になったら保持をやめる', async () => {
    const { serverSends } = await holdDraftAndUndo()
    expect(screen.getByText('draft A')).toBeInTheDocument()

    await serverSends({
      draft: { body: 'my reply', status: 'ready', error: null, metricId: 'metric-2' },
      inboundId: 'msg-2',
    })
    expect(replaceButton()).not.toBeInTheDocument()
    expect(markDraftPresentedFn).toHaveBeenLastCalledWith({
      data: { conversationId: CONV_ID, draftMetricId: 'metric-2' },
    })
  })

  it('タイマーが遅れても、期限を過ぎたら送る', async () => {
    await renderForm()
    type('hello')
    fireEvent.click(sendButton())

    vi.setSystemTime(Date.now() + 60_000)
    await flush(1_000)

    expect(sent()).toEqual(['hello'])
  })

  it('ログアウトの前に、待っている送信を送り切る', async () => {
    const finish = holdSend()
    await renderForm()
    type('hello')
    fireEvent.click(sendButton())

    let settled = ''
    await act(async () => void trackSends().settle().then((result) => (settled = result)))
    expect(sent()).toEqual(['hello'])
    expect(settled).toBe('')

    await finish({ ok: true })
    expect(settled).toBe('sent')
  })

  it('返信欄が結果を受け取っても、ログアウト前の送信の失敗が分かる', async () => {
    const finish = holdSend()
    await renderForm()
    type('hello')
    fireEvent.click(sendButton())

    let settled = ''
    await act(async () => void trackSends().settle().then((result) => (settled = result)))
    await finish({ ok: false, error: 'meta_error' })

    expect(settled).toBe('failed')
    expect(textbox()).toHaveValue('hello')
  })

  it('生成に失敗した後で保持した下書きを入れたら、再試行を出さず、保存されないと伝える', async () => {
    const { serverSends } = await holdDraftAndUndo()
    await serverSends({ draft: { body: '', status: 'pending', error: null }, inboundId: 'msg-2' })
    await serverSends({
      draft: { body: '', status: 'failed', error: 'server_error' },
      inboundId: 'msg-2',
    })

    fireEvent.click(replaceButton()!)

    expect(textbox()).toHaveValue('draft A')
    expect(screen.queryByRole('button', { name: '下書きを再生成する' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '破棄' })).not.toBeInTheDocument()
    expect(screen.getByText('この内容は自動保存されません。')).toBeInTheDocument()
  })

  // 生成中に、保持した下書き A を入れた状態
  async function applyHeldWhilePending() {
    const form = await holdDraftAndUndo()
    await form.serverSends({ draft: { body: '', status: 'pending', error: null }, inboundId: 'msg-2' })
    fireEvent.click(replaceButton()!)
    return form
  }

  it('生成中に保持した下書きを入れたら、後で届く下書きは置き換えずに保持する', async () => {
    vi.mocked(getDraftStatusFn).mockResolvedValue({ status: 'ready', body: 'draft B' } as never)
    await applyHeldWhilePending()
    await flush(3_500)

    expect(textbox()).toHaveValue('draft A')
    fireEvent.click(replaceButton()!)
    expect(textbox()).toHaveValue('draft B')
  })

  it('生成中に保持した下書きを入れた後で生成に失敗しても、再試行と破棄を出さない', async () => {
    vi.mocked(getDraftStatusFn).mockResolvedValue({ status: 'pending' } as never)
    const { serverSends } = await applyHeldWhilePending()
    await serverSends({
      draft: { body: '', status: 'failed', error: 'server_error' },
      inboundId: 'msg-2',
    })

    expect(textbox()).toHaveValue('draft A')
    expect(screen.queryByRole('button', { name: '下書きを再生成する' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '破棄' })).not.toBeInTheDocument()
    expect(screen.getByText('この内容は自動保存されません。')).toBeInTheDocument()
  })

  it('画像だけ失敗して離れた後に戻っても、新しい受信を知らせる', async () => {
    const finish = holdSend()
    const { leave, back, serverSends } = await renderForm({ media: true })
    type('hello')
    await attachImage()
    fireEvent.click(sendButton())
    await leave()
    await finish({
      ok: false,
      error: 'meta_error',
      parts: [
        { kind: 'text', ok: true },
        { kind: 'image', ok: false },
      ],
    })

    await serverSends({ draft: null, inboundId: 'msg-2' })
    await back()

    expect(screen.getByText(/新しいメッセージが届きました/)).toBeInTheDocument()
  })
})
