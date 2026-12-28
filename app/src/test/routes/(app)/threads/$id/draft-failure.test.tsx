// #85: AI 下書きの生成失敗・タイムアウトを伝えて、再試行できる。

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
import { getDraftStatusFn } from '~/routes/(app)/threads/$id/-lib/get-draft-status.fn'
import { regenerateDraftFn } from '~/routes/(app)/threads/$id/-lib/regenerate-draft.fn'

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
const pending: Draft = { body: '', status: 'pending', error: null }

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

// 画面の定期読み込みを模して、latestDraft を差し替えられる ReplyForm
async function renderForm(initial: Draft) {
  const { ReplyForm } = await import('~/routes/(app)/threads/$id/-components/ReplyForm')
  const server: { set: (next: Draft) => void } = { set: () => {} }
  function Harness() {
    const [draft, setDraft] = useState(initial)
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
  await flush(50)
  return (next: Draft) => act(() => server.set(next))
}

const retryButton = () => screen.queryByRole('button', { name: '下書きを再生成する' })

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.mocked(getDraftStatusFn).mockResolvedValue({ status: 'pending', body: null, error: null })
  vi.mocked(regenerateDraftFn).mockResolvedValue({ ok: true })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('ReplyForm の下書き生成失敗', () => {
  it('タイムアウトの後は、サーバーが pending のままでも再試行できる', async () => {
    const serverSends = await renderForm(pending)
    await flush(66_000)

    expect(screen.getByRole('alert')).toHaveTextContent('下書きの生成がタイムアウトしました')
    expect(retryButton()).toBeInTheDocument()

    await serverSends({ ...pending })
    expect(retryButton()).toBeInTheDocument()
    expect(screen.queryByText('下書き生成中…')).not.toBeInTheDocument()
  })

  it('タイムアウトの後に下書きが届いたら、表示してエラーを消す', async () => {
    const serverSends = await renderForm(pending)
    await flush(66_000)

    await serverSends({ body: 'late draft', status: 'ready', error: null })

    expect(screen.getByRole('textbox', { name: '返信本文' })).toHaveValue('late draft')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('生成中に failed になったら、次の画面読み込みを待たずに伝える', async () => {
    await renderForm(pending)
    vi.mocked(getDraftStatusFn).mockResolvedValue({ status: 'failed', body: null, error: 'x' })
    await flush(3_500)

    expect(screen.getByRole('alert')).toHaveTextContent('下書きの生成に失敗しました')
    expect(retryButton()).toBeInTheDocument()
  })

  it('ワンクリックで再試行し、再び失敗してもまた押せる', async () => {
    await renderForm({ body: '', status: 'failed', error: 'server_error' })

    await act(async () => fireEvent.click(retryButton()!))
    expect(regenerateDraftFn).toHaveBeenCalledWith({
      data: { conversationId: CONV_ID, instruction: undefined },
    })

    vi.mocked(getDraftStatusFn).mockResolvedValue({ status: 'failed', body: null, error: 'x' })
    await flush(3_500)

    expect(screen.getByRole('alert')).toHaveTextContent('下書きの生成に失敗しました')
    expect(retryButton()).toBeEnabled()
  })
  it('失敗を表示した後に再試行の本文が届いたら、失敗の表示を消す', async () => {
    const serverSends = await renderForm({ body: '', status: 'failed', error: 'server_error' })
    await act(async () => fireEvent.click(retryButton()!))
    vi.mocked(getDraftStatusFn).mockResolvedValue({ status: 'failed', body: null, error: 'x' })
    await flush(3_500)
    expect(screen.getByRole('alert')).toHaveTextContent('下書きの生成に失敗しました')

    await serverSends({ body: 'retried draft', status: 'ready', error: null })

    expect(screen.getByRole('textbox', { name: '返信本文' })).toHaveValue('retried draft')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('本文のない下書きの再試行がタイムアウトしても、また再試行できる', async () => {
    const serverSends = await renderForm({ body: '', status: 'failed', error: 'server_error' })

    await act(async () => fireEvent.click(retryButton()!))
    await serverSends({ ...pending })
    await flush(96_000)

    expect(screen.getByRole('alert')).toHaveTextContent('下書きの生成がタイムアウトしました')
    expect(retryButton()).toBeEnabled()
  })

  it('本文のある下書きの再生成がタイムアウトしたら、前の下書きのまま残す', async () => {
    const serverSends = await renderForm({ body: 'previous', status: 'ready', error: null })

    await act(async () => fireEvent.click(screen.getByRole('button', { name: '再生成' })))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '実行' })))
    await serverSends({ body: 'previous', status: 'pending', error: null })
    await flush(96_000)

    expect(screen.getByRole('alert')).toHaveTextContent('再生成がタイムアウトしました')
    expect(screen.getByRole('textbox', { name: '返信本文' })).toHaveValue('previous')
    expect(retryButton()).not.toBeInTheDocument()
  })
  async function regenerateAndTimeOut(serverSends: (next: Draft) => void, body: string) {
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '再生成' })))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '実行' })))
    await serverSends({ body, status: 'pending', error: null })
    await flush(96_000)
  }
  const textbox = () => screen.getByRole('textbox', { name: '返信本文' })

  it('本文が空の ready から再生成してタイムアウトしたら、再試行できる', async () => {
    const serverSends = await renderForm({ body: '', status: 'ready', error: null })
    await regenerateAndTimeOut(serverSends, '')

    expect(retryButton()).toBeInTheDocument()
  })

  it('タイムアウトの後に届いた新しい本文を反映する', async () => {
    const serverSends = await renderForm({ body: 'previous', status: 'ready', error: null })
    await regenerateAndTimeOut(serverSends, 'previous')

    await serverSends({ body: 'regenerated', status: 'ready', error: null })

    expect(textbox()).toHaveValue('regenerated')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('タイムアウトの後に編集していたら、本文を残して知らせる', async () => {
    const serverSends = await renderForm({ body: 'previous', status: 'ready', error: null })
    await regenerateAndTimeOut(serverSends, 'previous')
    fireEvent.change(textbox(), { target: { value: 'my edit' } })

    await serverSends({ body: 'regenerated', status: 'ready', error: null })

    expect(textbox()).toHaveValue('my edit')
    // 編集した内容で、届いた下書きを上書きしない
    fireEvent.change(textbox(), { target: { value: 'my edit 2' } })
    await flush(2_000)
    expect(saveDraftBodyFn).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '入力欄を置き換える' }))
    expect(textbox()).toHaveValue('regenerated')
  })

  it('タイムアウトの後の自動保存の反映は、届いた下書きとみなさない', async () => {
    const serverSends = await renderForm({
      body: 'previous',
      status: 'ready',
      error: null,
      version: 'v1',
    })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '再生成' })))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '実行' })))
    await serverSends({ body: 'previous', status: 'pending', error: null, version: 'v1' })
    await flush(96_000)
    fireEvent.change(textbox(), { target: { value: 'my edit' } })

    await serverSends({ body: 'my edit', status: 'ready', error: null, version: 'v1' })
    expect(screen.queryByRole('button', { name: '入力欄を置き換える' })).not.toBeInTheDocument()

    await serverSends({ body: 'regenerated', status: 'ready', error: null, version: 'v2' })
    expect(textbox()).toHaveValue('my edit')
    expect(screen.getByRole('button', { name: '入力欄を置き換える' })).toBeInTheDocument()
  })

  it('本文が空の下書きの再試行がタイムアウトした後、届いた成功を反映する', async () => {
    const serverSends = await renderForm({ body: '', status: 'ready', error: null, version: 'v1' })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '再生成' })))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '実行' })))
    await serverSends({ body: '', status: 'pending', error: null, version: 'v1' })
    await flush(96_000)

    await serverSends({ body: 'late success', status: 'ready', error: null, version: 'v2' })

    expect(textbox()).toHaveValue('late success')
    expect(retryButton()).not.toBeInTheDocument()
  })

  it('タイムアウトの後に失敗が届いたら、失敗を伝える', async () => {
    const serverSends = await renderForm({ body: 'previous', status: 'ready', error: null })
    await regenerateAndTimeOut(serverSends, 'previous')

    await serverSends({ body: 'previous', status: 'ready', error: 'server_error' })

    expect(screen.getByRole('alert')).toHaveTextContent('再生成に失敗しました')
    expect(textbox()).toHaveValue('previous')
  })
})
