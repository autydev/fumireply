import { Link } from '@tanstack/react-router'
import { dismissSendFailure, useSendFailures } from './send-failures'
import { XIcon } from '~/components/ui/icons'
import { m } from '~/paraglide/messages'

export function SendFailureNotice() {
  const failures = useSendFailures()

  return failures.map((failure) => (
    <div
      key={failure.conversationId}
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '8px 14px',
        fontSize: 12.5,
        background: 'var(--color-rose-soft)',
        color: 'var(--color-rose-ink)',
        borderBottom: '1px solid var(--color-line)',
      }}
    >
      <span style={{ flex: 1 }}>{m.send_failed_notice({ name: failure.customerName })}</span>
      <Link
        to="/threads/$id"
        params={{ id: failure.conversationId }}
        onClick={() => dismissSendFailure(failure.conversationId)}
        style={{ fontWeight: 600, textDecoration: 'underline' }}
      >
        {m.send_failed_open()}
      </Link>
      <button
        type="button"
        aria-label={m.common_close()}
        onClick={() => dismissSendFailure(failure.conversationId)}
        style={{ display: 'flex', padding: 4, cursor: 'pointer' }}
      >
        <XIcon size={12} />
      </button>
    </div>
  ))
}
