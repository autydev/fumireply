// @vitest-environment node
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'

const {
  mockGetCookie,
  mockSetCookie,
  mockVerifyAccessToken,
  mockRefreshSession,
  mockSelect,
  mockFrom,
  mockWhere,
  mockLimit,
} = vi.hoisted(() => ({
  mockGetCookie: vi.fn(),
  mockSetCookie: vi.fn(),
  mockVerifyAccessToken: vi.fn(),
  mockRefreshSession: vi.fn(),
  mockSelect: vi.fn(),
  mockFrom: vi.fn(),
  mockWhere: vi.fn(),
  mockLimit: vi.fn(),
}))

vi.mock('@tanstack/react-start/server', () => ({
  getCookie: mockGetCookie,
  setCookie: mockSetCookie,
}))

vi.mock('../services/auth', () => ({
  verifyAccessToken: mockVerifyAccessToken,
  refreshSession: mockRefreshSession,
}))

vi.mock('../db/client', () => ({
  dbAdmin: { select: mockSelect },
}))

// ---------------------------------------------------------------------------

const TENANT_ID = '11111111-1111-1111-1111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-2222-2222-222222222222'

type Server = (opts: { next: typeof next }) => Promise<unknown>

let server: Server
const next = vi.fn()

// 初回の読み込みは Vitest の既定の上限 (5 秒) を超えることがある
beforeAll(async () => {
  const { authMiddleware } = await import('./auth-middleware')
  server = authMiddleware.options.server as unknown as Server
}, 30_000)

function buildUser(overrides: Record<string, unknown> = {}) {
  return {
    id: 'user-1',
    email: 'operator@example.com',
    app_metadata: { tenant_id: TENANT_ID, role: 'operator' },
    user_metadata: {},
    ...overrides,
  }
}

function setCookies(cookies: { access?: string; refresh?: string }) {
  mockGetCookie.mockImplementation((name: string) => {
    if (name === 'sb-access-token') return cookies.access
    if (name === 'sb-refresh-token') return cookies.refresh
    return undefined
  })
}

function refreshedSession(user = buildUser()) {
  return { accessToken: 'new-access', refreshToken: 'new-refresh', user }
}

function expectNewTokensStored() {
  expect(mockSetCookie.mock.calls).toEqual([
    ['sb-access-token', 'new-access', expect.objectContaining({ httpOnly: true })],
    ['sb-refresh-token', 'new-refresh', expect.objectContaining({ httpOnly: true })],
  ])
}

async function expectLoginRedirect(error: string | undefined) {
  const thrown = await server({ next }).then(
    () => {
      throw new Error('expected redirect')
    },
    (err: unknown) => err,
  )

  expect(thrown).toBeInstanceOf(Response)
  expect((thrown as { options: unknown }).options).toMatchObject({
    to: '/login',
    search: { returnTo: undefined, error },
  })
  expect(next).not.toHaveBeenCalled()
}

function passedUser() {
  expect(next).toHaveBeenCalledTimes(1)
  return next.mock.calls[0][0].context.user
}

beforeEach(() => {
  vi.resetAllMocks()
  setCookies({ access: 'access-token', refresh: 'refresh-token' })
  mockVerifyAccessToken.mockResolvedValue(buildUser())
  mockSelect.mockReturnValue({ from: mockFrom })
  // 実際の drizzle と同じく、where を省いても limit を呼べる形にする
  mockFrom.mockReturnValue({ where: mockWhere, limit: mockLimit })
  mockWhere.mockReturnValue({ limit: mockLimit })
  mockLimit.mockResolvedValue([{ status: 'active' }])
})

describe('authMiddleware', () => {
  it('B1: Cookie が両方なければ /login へ', async () => {
    setCookies({})

    await expectLoginRedirect(undefined)
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('B2: 有効な access Cookie なら更新せずに通す', async () => {
    await server({ next })

    expect(mockVerifyAccessToken).toHaveBeenCalledWith('access-token')
    expect(mockRefreshSession).not.toHaveBeenCalled()
    expect(mockSetCookie).not.toHaveBeenCalled()
    expect(passedUser()).toEqual({
      id: 'user-1',
      email: 'operator@example.com',
      tenantId: TENANT_ID,
      role: 'operator',
    })
  })

  it('B3: access Cookie がなくても refresh Cookie で復帰する', async () => {
    setCookies({ refresh: 'refresh-token' })
    mockRefreshSession.mockResolvedValue(refreshedSession())

    await server({ next })

    expect(mockVerifyAccessToken).not.toHaveBeenCalled()
    expect(mockRefreshSession).toHaveBeenCalledWith('refresh-token')
    expectNewTokensStored()
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('B4: access token が期限切れなら更新して通す', async () => {
    mockVerifyAccessToken.mockResolvedValue(null)
    mockRefreshSession.mockResolvedValue(
      refreshedSession(
        buildUser({
          id: 'user-2',
          email: 'refreshed@example.com',
          app_metadata: { tenant_id: OTHER_TENANT_ID, role: 'reviewer' },
        }),
      ),
    )

    await server({ next })

    expect(mockRefreshSession).toHaveBeenCalledWith('refresh-token')
    expectNewTokensStored()
    expect(passedUser()).toEqual({
      id: 'user-2',
      email: 'refreshed@example.com',
      tenantId: OTHER_TENANT_ID,
      role: 'reviewer',
    })
  })

  it('B5: 更新に失敗したら /login へ', async () => {
    mockVerifyAccessToken.mockResolvedValue(null)
    mockRefreshSession.mockResolvedValue(null)

    await expectLoginRedirect(undefined)
    expect(mockSetCookie).not.toHaveBeenCalled()
  })

  it.each([
    ['tenant_id がない', {}],
    ['tenant_id が空文字', { tenant_id: '' }],
  ])('B6: %s 場合は no_tenant', async (_label, appMetadata) => {
    mockVerifyAccessToken.mockResolvedValue(buildUser({ app_metadata: appMetadata }))

    await expectLoginRedirect('no_tenant')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('B7: user_metadata にだけ tenant_id と role があっても使わない', async () => {
    mockVerifyAccessToken.mockResolvedValue(
      buildUser({ app_metadata: {}, user_metadata: { tenant_id: TENANT_ID, role: 'operator' } }),
    )

    await expectLoginRedirect('no_tenant')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it.each([
    ['role が app_metadata にもある', { tenant_id: TENANT_ID, role: 'reviewer' }, 'reviewer'],
    ['role が app_metadata にない', { tenant_id: TENANT_ID }, null],
  ])(
    'B7: user_metadata の値より app_metadata を使う (%s)',
    async (_label, appMetadata, expectedRole) => {
      mockVerifyAccessToken.mockResolvedValue(
        buildUser({
          app_metadata: appMetadata,
          user_metadata: { tenant_id: OTHER_TENANT_ID, role: 'operator' },
        }),
      )

      await server({ next })

      expect(passedUser()).toMatchObject({ tenantId: TENANT_ID, role: expectedRole })
    },
  )

  it.each([
    ['0 件', []],
    ['suspended', [{ status: 'suspended' }]],
    ['未知の状態', [{ status: 'archived' }]],
  ])('B8: テナントが有効でなければ tenant_suspended (%s)', async (_label, rows) => {
    mockLimit.mockResolvedValue(rows)

    await expectLoginRedirect('tenant_suspended')
  })

  it('B9: テナントの検索条件は利用者の tenant_id', async () => {
    await server({ next })

    expect(mockWhere).toHaveBeenCalledTimes(1)
    const query = new PgDialect().sqlToQuery(mockWhere.mock.calls[0][0] as SQL)
    expect(query.sql).toBe('"tenants"."id" = $1')
    expect(query.params).toEqual([TENANT_ID])
  })

  it.each([
    ['operator', 'operator'],
    ['reviewer', 'reviewer'],
    ['admin', null],
    [undefined, null],
  ])('B10: role が %s なら context の role は %s', async (role, expected) => {
    mockVerifyAccessToken.mockResolvedValue(
      buildUser({ app_metadata: { tenant_id: TENANT_ID, role } }),
    )

    await server({ next })

    expect(passedUser().role).toBe(expected)
  })

  it('B11: テナントの検索が失敗したら通さない', async () => {
    mockLimit.mockRejectedValue(new Error('DB unavailable'))

    await expect(server({ next })).rejects.toThrow('DB unavailable')
    expect(next).not.toHaveBeenCalled()
  })
})
