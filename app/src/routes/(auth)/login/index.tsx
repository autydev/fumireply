import { createFileRoute } from '@tanstack/react-router'
import { useEffect } from 'react'
import { resetSearch } from '~/routes/(app)/inbox/-components/useConversationSearch'
import { LoginForm } from './-components/LoginForm'
import { LanguageToggle } from '~/routes/(app)/-components/LanguageToggle'

export const Route = createFileRoute('/(auth)/login/')({
  ssr: false,
  validateSearch: (search: Record<string, unknown>) => ({
    returnTo:
      typeof search.returnTo === 'string' && search.returnTo.startsWith('/')
        ? search.returnTo
        : undefined,
    error: typeof search.error === 'string' ? search.error : undefined,
  }),
  component: LoginPage,
})

function LoginPage() {
  // 前の利用者の検索結果を残さない (#87)
  useEffect(resetSearch, [])
  const { returnTo } = Route.useSearch()
  return (
    <div style={{ position: 'relative' }}>
      <div style={{ position: 'absolute', top: 16, right: 16, zIndex: 10 }}>
        <LanguageToggle />
      </div>
      <LoginForm returnTo={returnTo} />
    </div>
  )
}
