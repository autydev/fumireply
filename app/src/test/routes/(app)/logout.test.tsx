// #138: ログアウトの前に返信を送り切る。待つ間は操作できず、送れなければ勝手に進まない。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'

const navigate = vi.fn()
vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ navigate }) }))
vi.mock('~/server/fns/logout.fn', () => ({ logoutFn: vi.fn() }))

import { logoutFn } from '~/server/fns/logout.fn'
import { useLogout } from '~/routes/(app)/-components/useLogout'
import {
  beginSend,
  finishSend,
  getEntry,
  registerQueuedSend,
  resetOutbox,
} from '~/routes/(app)/-components/outbox'

const reply = {
  conversationId: 'c1',
  customerName: 'Alice',
  body: 'hello',
  draftBody: '',
  inboundId: 'msg-1',
  attachment: null,
}

function Harness() {
  const { logout, dialog } = useLogout()
  return (
    <>
      <button type="button" onClick={logout}>
        logout
      </button>
      {dialog}
    </>
  )
}

// ダイアログが開いていれば、その中のボタンを押す
async function click(name: string) {
  const open = document.querySelector<HTMLDialogElement>('dialog[open]')
  const scope = name === 'logout' || !open ? screen : within(open)
  await act(async () => fireEvent.click(scope.getByRole('button', { name, hidden: true })))
}
const openDialog = () => document.querySelector('dialog[open]')?.textContent ?? ''
const flush = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

// 猶予中の送信がある返信欄の代わり
function queueSend() {
  let queued = true
  const flushSend = vi.fn(() => {
    if (!queued) return
    queued = false
    beginSend(reply)
  })
  return { flushSend, unregister: registerQueuedSend({ flush: flushSend, isQueued: () => queued }) }
}

let cleanupQueued = () => {}

beforeEach(() => {
  vi.clearAllMocks()
  resetOutbox()
  vi.useFakeTimers()
  // jsdom は <dialog> の開閉を実装していない
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
})
afterEach(() => {
  cleanupQueued()
  cleanupQueued = () => {}
  vi.useRealTimers()
})

describe('ログアウト', () => {
  it('送信がなければ、そのままログアウトする', async () => {
    render(<Harness />)
    await click('logout')

    expect(logoutFn).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(openDialog()).toBe('')
  })

  it('猶予中なら確認する。やめると送らず、ログアウトしない', async () => {
    const { flushSend, unregister } = queueSend()
    cleanupQueued = unregister
    render(<Harness />)
    await click('logout')
    expect(openDialog()).toContain('送信待ちの返信があります')

    await click('キャンセル')

    expect(flushSend).not.toHaveBeenCalled()
    expect(logoutFn).not.toHaveBeenCalled()
  })

  it('送り終わるまで待つ。連打しても 1 回だけ進む', async () => {
    const { unregister } = queueSend()
    cleanupQueued = unregister
    render(<Harness />)
    await click('logout')
    await click('送信してログアウト')
    await click('logout')
    expect(openDialog()).toContain('送信の完了を待って')
    expect(logoutFn).not.toHaveBeenCalled()

    await act(async () => finishSend('c1', { status: 'sent' }))

    expect(logoutFn).toHaveBeenCalledTimes(1)
  })

  it('送れなければログアウトを止める。戻ると失敗の記録が残る', async () => {
    beginSend(reply)
    render(<Harness />)
    await click('logout')
    await act(async () => finishSend('c1', { status: 'failed', message: 'x' }))

    expect(openDialog()).toContain('返信を送信できませんでした')
    await click('画面に戻る')

    expect(logoutFn).not.toHaveBeenCalled()
    expect(getEntry('c1')?.status).toBe('failed')

    // 失敗を確認した後は、ログアウトできる
    await click('logout')
    expect(logoutFn).toHaveBeenCalledTimes(1)
  })

  it('確認している間に猶予が切れて失敗しても、ログアウトしない', async () => {
    const { flushSend, unregister } = queueSend()
    cleanupQueued = unregister
    render(<Harness />)
    await click('logout')

    await act(async () => {
      flushSend()
      finishSend('c1', { status: 'failed', message: 'x' })
    })
    await click('送信してログアウト')

    expect(openDialog()).toContain('返信を送信できませんでした')
    expect(logoutFn).not.toHaveBeenCalled()
  })

  it('ログアウトに失敗したら伝えて、送信の記録を残す。もう一度試せる', async () => {
    beginSend(reply)
    finishSend('c1', { status: 'failed', message: 'x' })
    vi.mocked(logoutFn).mockRejectedValueOnce(new Error('offline'))
    render(<Harness />)
    await click('logout')

    expect(openDialog()).toContain('ログアウトできませんでした')
    expect(navigate).not.toHaveBeenCalled()
    expect(getEntry('c1')?.status).toBe('failed')

    await click('もう一度試す')
    expect(logoutFn).toHaveBeenCalledTimes(2)
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(getEntry('c1')).toBeUndefined()
  })

  it('ログアウト後の画面の移動に失敗したら、画面に戻さず読み込み直して移る', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { assign })
    navigate.mockRejectedValueOnce(new Error('chunk load failed'))
    render(<Harness />)
    await click('logout')

    expect(assign).toHaveBeenCalledWith('/login')
    expect(openDialog()).not.toContain('ログアウトできませんでした')
    expect(logoutFn).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

  it('結果が返らなければ確認し、選べばログアウトする', async () => {
    beginSend(reply)
    render(<Harness />)
    await click('logout')
    await flush(25_000)

    expect(openDialog()).toContain('送信の結果を確認できていません')
    expect(logoutFn).not.toHaveBeenCalled()

    await click('ログアウトする')
    expect(logoutFn).toHaveBeenCalledTimes(1)
    expect(getEntry('c1')).toBeUndefined()
  })
})
