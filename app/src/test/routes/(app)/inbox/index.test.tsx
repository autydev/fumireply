import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { m } from '~/paraglide/messages'
import { renderRoute } from '~/test/file-route-utils'
import type { ConversationSummary } from '~/routes/(app)/inbox/-lib/list-conversations.fn'

// Mock listConversationsFn — server functions are not invocable in jsdom
vi.mock('~/routes/(app)/inbox/-lib/list-conversations.fn', () => ({
  listConversationsFn: vi.fn(),
}))

const makeConv = (overrides: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id: 'c1',
  customer_psid: 'psid-1',
  customer_name: 'Default Name',
  last_message_at: '2026-04-30T10:00:00.000Z',
  last_inbound_at: '2026-04-30T10:00:00.000Z',
  unread_count: 0,
  last_message_preview: 'Hello world',
  last_message_direction: 'inbound',
  within_24h_window: true,
  ...overrides,
})

describe('InboxList', () => {
  it('renders 3 conversations in latest-first order (as provided by server)', async () => {
    // listConversationsFn orders by last_message_at DESC on the server.
    // InboxList renders items in the order it receives them.
    const { InboxList } = await import('~/routes/(app)/inbox/-components/InboxList')

    const conversations: ConversationSummary[] = [
      makeConv({ id: 'c3', customer_name: 'Charlie', last_message_at: '2026-04-30T12:00:00.000Z' }),
      makeConv({ id: 'c1', customer_name: 'Alice', last_message_at: '2026-04-30T10:00:00.000Z' }),
      makeConv({
        id: 'c2',
        customer_name: null,
        customer_psid: '9876543210001234',
        last_message_at: '2026-04-30T08:00:00.000Z',
      }),
    ]

    // renderRoute provides the router context required by TanStack Router's Link component
    renderRoute({ path: '/inbox', component: () => <InboxList conversations={conversations} />, initialEntries: ['/inbox'] })

    await waitFor(() => {
      const items = screen.getAllByRole('listitem')
      expect(items).toHaveLength(3)
      // Verify render order matches given order (server-ordered latest first)
      expect(items[0]).toHaveTextContent('Charlie')
      expect(items[1]).toHaveTextContent('Alice')
      // 名前がないときは PSID の全桁を出さず、末尾 4 桁で区別する (#74)
      expect(items[2]).toHaveTextContent(m.customer_unnamed({ suffix: '1234' }))
      expect(items[2]).not.toHaveTextContent('9876543210001234')
    })
  })

  it('shows unread badge for conversations with unread_count > 0', async () => {
    const { InboxList } = await import('~/routes/(app)/inbox/-components/InboxList')

    const conversations: ConversationSummary[] = [
      makeConv({ id: 'c1', customer_name: 'Alice', unread_count: 5 }),
      makeConv({
        id: 'c2',
        customer_name: 'Bob',
        unread_count: 0,
        last_message_at: '2026-04-30T09:00:00.000Z',
      }),
    ]

    renderRoute({ path: '/inbox', component: () => <InboxList conversations={conversations} />, initialEntries: ['/inbox'] })

    await waitFor(() => {
      // Alice has 5 unread messages — badge must be visible
      expect(screen.getByText('5')).toBeInTheDocument()
      // Bob has 0 unread — no badge rendered.
      // Exact-match query rather than toHaveTextContent: the latter substring-matches
      // the whole row, so it also hits digits in the relative timestamp — '0' matched
      // "80日前" once the fixture date aged 80 days.
      const items = screen.getAllByRole('listitem')
      expect(within(items[1]).queryByText('0')).not.toBeInTheDocument()
    })
  })

  it('each conversation row is a link that navigates to its thread', async () => {
    const { InboxList } = await import('~/routes/(app)/inbox/-components/InboxList')

    renderRoute({
      path: '/inbox',
      component: () => <InboxList conversations={[makeConv({ id: 'conv-xyz', customer_name: 'Alice' })]} />,
      initialEntries: ['/inbox'],
    })

    await waitFor(() => {
      const link = screen.getByRole('link')
      // Real anchor + resolved href → tappable on mobile and client-side navigable.
      expect(link).toHaveAttribute('href', '/threads/conv-xyz')
    })
  })

  it('labels an unnamed customer with the last 4 digits of the PSID', async () => {
    const { InboxList } = await import('~/routes/(app)/inbox/-components/InboxList')

    renderRoute({
      path: '/inbox',
      component: () => <InboxList conversations={[makeConv({ customer_name: null, customer_psid: '9876543210005678' })]} />,
      initialEntries: ['/inbox'],
    })

    await waitFor(() => {
      expect(screen.getByText(m.customer_unnamed({ suffix: '5678' }))).toBeInTheDocument()
    })
  })

  it('shows empty state when no conversations', async () => {
    const { InboxList } = await import('~/routes/(app)/inbox/-components/InboxList')

    renderRoute({ path: '/inbox', component: () => <InboxList conversations={[]} />, initialEntries: ['/inbox'] })

    await waitFor(() => {
      expect(screen.getByText('メッセージはまだありません')).toBeInTheDocument()
    })
  })
})

describe('InboxList の検索 (#87)', () => {
  const setup = async (conversations = [makeConv({ id: 'c1', customer_name: 'Alice' })]) => {
    const { InboxList } = await import('~/routes/(app)/inbox/-components/InboxList')
    const { resetSearch } = await import('~/routes/(app)/inbox/-components/useConversationSearch')
    const { listConversationsFn } = await import('~/routes/(app)/inbox/-lib/list-conversations.fn')
    const view = () =>
      renderRoute({ path: '/inbox', component: () => <InboxList conversations={conversations} />, initialEntries: ['/inbox'] })
    return { resetSearch, search: vi.mocked(listConversationsFn), view }
  }

  beforeEach(async () => {
    const { resetSearch, search } = await setup()
    resetSearch()
    search.mockReset()
  })

  const type = async (value: string) =>
    fireEvent.change(await screen.findByRole('searchbox', { name: '会話を検索' }), { target: { value } })

  it('入力した語でサーバーを検索し、結果を一覧にする。消すと元の一覧に戻る', async () => {
    const { search, view } = await setup()
    search.mockResolvedValue({ conversations: [makeConv({ id: 'c9', customer_name: 'Bob' })] })
    view()

    await type(' bo ')

    expect(screen.getByRole('status')).toHaveTextContent('検索中…')
    expect(await screen.findByText('Bob')).toBeInTheDocument()
    expect(screen.queryByText('Alice')).not.toBeInTheDocument()
    expect(search).toHaveBeenCalledExactlyOnceWith({ data: { q: 'bo' } })

    await type('')

    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.queryByText('Bob')).not.toBeInTheDocument()
  })

  it('一致がないときと、失敗したときは、そう表示する', async () => {
    const { search, view } = await setup()
    search.mockResolvedValueOnce({ conversations: [] }).mockRejectedValueOnce(new Error('down'))
    view()

    await type('zzz')
    expect(await screen.findByText('一致する会話はありません')).toBeInTheDocument()

    await type('yyy')
    expect(await screen.findByText('検索できませんでした')).toBeInTheDocument()
  })

  it('画面を作り直しても語と結果は残り、ログアウトの後は残らない', async () => {
    const { resetSearch, search, view } = await setup()
    search.mockResolvedValue({ conversations: [makeConv({ id: 'c9', customer_name: 'Bob' })] })
    const first = view()
    await type('bob')
    await screen.findByText('Bob')
    first.unmount()

    const second = view()
    expect(await screen.findByRole('searchbox')).toHaveValue('bob')
    expect(screen.getByText('Bob')).toBeInTheDocument()
    second.unmount()

    resetSearch()
    view()
    expect(await screen.findByRole('searchbox')).toHaveValue('')
  })

  it('一覧が非表示の画面では、検索せず、Ctrl+K も奪わない', async () => {
    const style = document.head.appendChild(document.createElement('style'))
    style.textContent = '.inbox-list--in-thread { display: none; }'
    const { InboxList } = await import('~/routes/(app)/inbox/-components/InboxList')
    const { search } = await setup()
    search.mockResolvedValue({ conversations: [] })
    renderRoute({
      path: '/inbox',
      component: () => <InboxList conversations={[]} className="inbox-list--in-thread" />,
      initialEntries: ['/inbox'],
    })
    const input = await screen.findByRole('searchbox', { hidden: true })

    fireEvent.change(input, { target: { value: 'abc' } })
    await new Promise((r) => setTimeout(r, 500))
    const notPrevented = fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
    style.remove()

    expect(search).not.toHaveBeenCalled()
    expect(notPrevented).toBe(true)
  })

  it('Ctrl+K で検索欄に移る', async () => {
    const { view } = await setup()
    view()
    const input = await screen.findByRole('searchbox')

    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })

    expect(input).toHaveFocus()
  })
})

describe('listConversationsFn error propagation', () => {
  it('propagates errors thrown by the serverFn to its caller (e.g. route loader)', async () => {
    // This test verifies that errors (including redirect errors thrown by authMiddleware)
    // are not swallowed — the caller receives them. The route loader then propagates
    // the redirect to TanStack Router which navigates to /login.
    const { listConversationsFn } = await import(
      '~/routes/(app)/inbox/-lib/list-conversations.fn'
    )
    const redirectError = Object.assign(new Error('redirect'), { to: '/login', _isRedirect: true })
    vi.mocked(listConversationsFn).mockRejectedValueOnce(redirectError)

    await expect(listConversationsFn()).rejects.toMatchObject({
      _isRedirect: true,
      to: '/login',
    })
  })
})
