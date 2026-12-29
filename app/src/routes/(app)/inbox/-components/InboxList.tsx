import { useEffect, useRef } from 'react'
import { Link } from '@tanstack/react-router'
import type { ConversationSummary } from '../-lib/list-conversations.fn'
import { slaState, formatTime } from '../-lib/sla-helpers'
import { Avatar } from '~/components/ui/avatar'
import { SearchIcon, ClockIcon, InboxIcon } from '~/components/ui/icons'
import { m } from '~/paraglide/messages'
import { customerDisplayName } from '~/lib/customer-name'
import { isHidden, useConversationSearch } from './useConversationSearch'

type FilterKey = 'all' | 'unread' | 'overdue'

type Props = {
  conversations: ConversationSummary[]
  selectedId?: string
  filter?: FilterKey
  onFilterChange?: (f: FilterKey) => void
  className?: string
}

export function InboxList({ conversations, selectedId, filter = 'all', onFilterChange, className }: Props) {
  const listRef = useRef<HTMLDivElement>(null)
  const { query, setQuery, q, results, failed } = useConversationSearch(conversations, listRef)
  const list = q ? (results ?? []) : conversations
  const searchRef = useRef<HTMLInputElement>(null)
  // ⌘K / Ctrl+K で検索欄へ
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k') return
      // 検索欄が見えないときは、ブラウザの操作を奪わない
      if (isHidden(listRef.current)) return
      e.preventDefault()
      searchRef.current?.focus()
      searchRef.current?.select()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  const filters: { key: FilterKey; label: string; count: number }[] = [
    { key: 'all', label: m.inbox_filter_all(), count: list.length },
    { key: 'unread', label: m.inbox_filter_unread(), count: list.filter((c) => c.unread_count > 0).length },
    {
      key: 'overdue',
      label: m.inbox_filter_overdue(),
      count: list.filter((c) => {
        const s = slaState(c)
        return s === 'overdue' || s === 'warn'
      }).length,
    },
  ]

  const filtered = list.filter((c) => {
    if (filter === 'unread') return c.unread_count > 0
    if (filter === 'overdue') {
      const s = slaState(c)
      return s === 'overdue' || s === 'warn'
    }
    return true
  })

  const emptyTitle = !q
    ? conversations.length === 0
      ? m.inbox_list_empty_title()
      : m.inbox_list_filtered_empty()
    : results === null
      ? failed
        ? m.inbox_search_failed()
        : m.inbox_search_loading()
      : results.length === 0
        ? m.inbox_search_empty()
        : m.inbox_list_filtered_empty()

  return (
    <div
      ref={listRef}
      className={className ? `inbox-list ${className}` : 'inbox-list'}
      style={{
        background: 'var(--color-bg-raised)',
        borderRight: '1px solid var(--color-line)',
      }}
    >
      {/* Header */}
      <div style={{ padding: '14px 16px 10px', borderBottom: '1px solid var(--color-line)' }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 10 }}>
          <span style={{ fontSize: 15, fontWeight: 700 }}>{m.nav_inbox()}</span>
          <span style={{ fontSize: 11.5, color: 'var(--color-ink-3)', fontFamily: 'var(--font-mono)' }}>
            {m.inbox_conversation_count({ count: list.length })}
          </span>
        </div>
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '7px 10px',
            background: 'var(--color-bg-sunken)',
            border: '1px solid var(--color-line)',
            borderRadius: 8,
            cursor: 'text',
            width: '100%',
          }}
        >
          <SearchIcon size={13} />
          <input
            ref={searchRef}
            type="search"
            aria-label={m.inbox_search_aria()}
            placeholder={m.inbox_search_placeholder()}
            value={query}
            maxLength={100}
            onChange={(e) => setQuery(e.target.value)}
            style={{
              flex: 1,
              minWidth: 0,
              border: 'none',
              background: 'transparent',
              fontSize: 12.5,
              color: 'var(--color-ink)',
            }}
          />
          <span
            aria-hidden="true"
            style={{
              fontSize: 10.5,
              fontFamily: 'var(--font-mono)',
              color: 'var(--color-ink-4)',
              background: 'var(--color-bg-hover)',
              border: '1px solid var(--color-line)',
              borderRadius: 4,
              padding: '1px 5px',
            }}
          >
            ⌘K
          </span>
        </label>
      </div>

      {/* Filter chips */}
      <div
        style={{
          display: 'flex',
          gap: 6,
          padding: '8px 14px',
          borderBottom: '1px solid var(--color-line)',
          flexWrap: 'wrap',
        }}
      >
        {filters.map((f) => (
          <button
            key={f.key}
            onClick={() => onFilterChange?.(f.key)}
            aria-pressed={filter === f.key}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              padding: '3px 10px',
              borderRadius: 999,
              fontSize: 12,
              fontWeight: filter === f.key ? 600 : 500,
              background: filter === f.key ? 'var(--color-bg-active)' : 'transparent',
              color: filter === f.key ? 'var(--color-ink)' : 'var(--color-ink-3)',
              cursor: 'pointer',
              transition: 'background 120ms',
            }}
          >
            {f.label}
            <span
              style={{
                fontSize: 10.5,
                fontFamily: 'var(--font-mono)',
                color: filter === f.key ? 'var(--color-ink-2)' : 'var(--color-ink-4)',
              }}
            >
              {f.count}
            </span>
          </button>
        ))}
      </div>

      {/* Conversation list */}
      {filtered.length === 0 ? (
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '24px',
            textAlign: 'center',
            gap: 10,
          }}
        >
          <div
            style={{
              width: 48,
              height: 48,
              borderRadius: 14,
              background: 'var(--color-bg-sunken)',
              border: '1px solid var(--color-line)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--color-ink-4)',
              marginBottom: 2,
            }}
          >
            {!q && conversations.length === 0 ? <InboxIcon size={22} /> : <SearchIcon size={20} />}
          </div>
          <span role="status" style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-ink-2)' }}>
            {emptyTitle}
          </span>
          {!q && conversations.length === 0 && (
            <span style={{ fontSize: 12, color: 'var(--color-ink-4)', lineHeight: 1.6, maxWidth: 210 }}>
              {m.inbox_list_empty_subtitle()}
            </span>
          )}
        </div>
      ) : (
        <ul role="list" style={{ flex: 1, overflowY: 'auto', listStyle: 'none', margin: 0, padding: 0 }}>
          {filtered.map((conv, i) => {
            const sla = slaState(conv)
            const isSelected = selectedId === conv.id
            const isUnread = conv.unread_count > 0

            return (
              <li key={conv.id} style={{ listStyle: 'none' }}>
              <Link
                to="/threads/$id"
                params={{ id: conv.id }}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 10,
                  padding: '11px 14px',
                  borderBottom: '1px solid var(--color-line)',
                  background: isSelected
                    ? 'var(--color-bg-active)'
                    : isUnread
                      ? 'var(--color-primary-soft)'
                      : 'transparent',
                  textDecoration: 'none',
                  color: 'inherit',
                  position: 'relative',
                  cursor: 'pointer',
                  transition: 'background 120ms',
                }}
                onMouseEnter={(e) => {
                  if (!isSelected) e.currentTarget.style.background = 'var(--color-bg-hover)'
                }}
                onMouseLeave={(e) => {
                  if (!isSelected)
                    e.currentTarget.style.background = isUnread
                      ? 'var(--color-primary-soft)'
                      : 'transparent'
                }}
              >
                {/* Unread dot */}
                {isUnread && (
                  <div
                    style={{
                      position: 'absolute',
                      left: 4,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: 'var(--color-primary)',
                      flexShrink: 0,
                    }}
                  />
                )}

                <Avatar name={conv.customer_name ?? conv.customer_psid} size={36} seed={i} />

                <div style={{ flex: 1, minWidth: 0 }}>
                  {/* Line 1: name + time */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 3 }}>
                    <span
                      style={{
                        fontSize: 13,
                        fontWeight: isUnread ? 700 : 500,
                        color: 'var(--color-ink)',
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {customerDisplayName(conv.customer_name, conv.customer_psid)}
                    </span>
                    <span
                      suppressHydrationWarning
                      style={{
                        fontSize: 11,
                        color: 'var(--color-ink-3)',
                        fontFamily: 'var(--font-mono)',
                        flexShrink: 0,
                      }}
                    >
                      {formatTime(conv.last_message_at)}
                    </span>
                  </div>

                  {/* Preview */}
                  <div
                    style={{
                      fontSize: 12.5,
                      color: isUnread ? 'var(--color-ink-2)' : 'var(--color-ink-3)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      marginBottom: 4,
                    }}
                  >
                    {conv.last_message_direction === 'outbound' && (
                      <span style={{ color: 'var(--color-ink-4)' }}>{m.inbox_you_prefix()}</span>
                    )}
                    {conv.last_message_preview || m.inbox_no_message()}
                  </div>

                  {/* Meta: 24h window + SLA */}
                  <div suppressHydrationWarning style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                    {!conv.within_24h_window && (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          fontSize: 10.5,
                          fontWeight: 600,
                          color: 'var(--color-rose-ink)',
                          background: 'var(--color-rose-soft)',
                          border: '1px solid oklch(0.65 0.18 20 / 0.2)',
                          borderRadius: 4,
                          padding: '1px 6px',
                        }}
                      >
                        {m.thread_window_outside_24h()}
                      </span>
                    )}
                    {sla === 'overdue' && (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          fontSize: 10.5,
                          fontWeight: 600,
                          color: 'var(--color-rose-ink)',
                          background: 'var(--color-rose-soft)',
                          border: '1px solid oklch(0.65 0.18 20 / 0.2)',
                          borderRadius: 4,
                          padding: '1px 6px',
                        }}
                      >
                        <ClockIcon size={9} />
                        4h+
                      </span>
                    )}
                    {sla === 'warn' && (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          fontSize: 10.5,
                          fontWeight: 600,
                          color: 'var(--color-amber-ink)',
                          background: 'var(--color-amber-soft)',
                          border: '1px solid oklch(0.78 0.13 75 / 0.2)',
                          borderRadius: 4,
                          padding: '1px 6px',
                        }}
                      >
                        <ClockIcon size={9} />
                        2h+
                      </span>
                    )}
                    {sla === 'policy-warn' && (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          fontSize: 10.5,
                          fontWeight: 600,
                          color: 'var(--color-amber-ink)',
                          background: 'var(--color-amber-soft)',
                          border: '1px solid oklch(0.78 0.13 75 / 0.2)',
                          borderRadius: 4,
                          padding: '1px 6px',
                        }}
                      >
                        {m.thread_window_24h_approaching()}
                      </span>
                    )}
                    {isUnread && conv.unread_count > 0 && (
                      <span
                        style={{
                          marginLeft: 'auto',
                          background: 'var(--color-rose)',
                          color: 'white',
                          fontSize: 10.5,
                          fontWeight: 700,
                          padding: '2px 6px',
                          borderRadius: 999,
                          minWidth: 18,
                          textAlign: 'center',
                        }}
                      >
                        {conv.unread_count}
                      </span>
                    )}
                  </div>
                </div>
              </Link>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
