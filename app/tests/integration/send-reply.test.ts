// @vitest-environment node
// Integration: send-reply full user story — auth → listConversations → getConversation → sendReply
// Tests the complete sendReply business logic with shared mock DB state and MSW Meta API

import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'

const s3Mock = mockClient(S3Client)

vi.mock('~/server/db/client', () => ({ db: {}, dbAdmin: {} }))
vi.mock('~/server/services/crypto', () => ({
  getMasterKey: vi.fn().mockResolvedValue(Buffer.alloc(32)),
  decryptToken: vi.fn().mockReturnValue('page-access-token-xyz'),
  encryptToken: vi.fn().mockReturnValue(Buffer.from('encrypted')),
}))
vi.mock('~/server/db/with-tenant', () => ({
  withTenant: (...args: unknown[]) => mockWithTenant(...args),
}))

const mockWithTenant = vi.fn()

const META_SEND_URL = 'https://graph.facebook.com/v27.0/me/messages'

const TENANT_ID  = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const USER_ID    = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CONV_ID    = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const MSG_ID     = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const PSID       = '123456789'

const LAST_INBOUND_AT = new Date(Date.now() - 3 * 60 * 60 * 1000)   // 3h ago — within window
const OLD_INBOUND_AT  = new Date(Date.now() - 30 * 60 * 60 * 1000)  // 30h ago — outside window

const server = setupServer()
beforeAll(() => {
  vi.stubEnv('DATABASE_URL', 'postgresql://test:test@localhost:5432/test')
  vi.stubEnv('DATABASE_URL_SERVICE_ROLE', 'postgresql://test:test@localhost:5432/test')
  vi.stubEnv('SUPABASE_URL', 'https://test.supabase.co')
  vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'test-key')
  vi.stubEnv('SUPABASE_SECRET_KEY', 'test-secret')
  vi.stubEnv('META_APP_ID', 'test-app-id')
  vi.stubEnv('META_APP_SECRET_SSM_KEY', '/test/meta/secret')
  vi.stubEnv('WEBHOOK_VERIFY_TOKEN_SSM_KEY', '/test/webhook/token')
  vi.stubEnv('ANTHROPIC_API_KEY_SSM_KEY', '/test/anthropic/key')
  vi.stubEnv('AWS_REGION', 'ap-northeast-1')
  vi.stubEnv('MEDIA_BUCKET_NAME', 'test-media-bucket')
  server.listen({ onUnhandledRequest: 'warn' })
})
afterEach(() => {
  server.resetHandlers()
  vi.clearAllMocks()
  s3Mock.reset()
})
afterAll(() => {
  server.close()
  vi.unstubAllEnvs()
})

import { handleSendReply } from '~/routes/(app)/threads/$id/-lib/send-reply.server'
import { aiDrafts, conversations } from '~/server/db/schema'
import type { TenantTx } from '~/server/db/with-tenant'

// Build a mock tx whose Drizzle query chain resolves in the correct sequence.
// handleSendReply calls:
//   1. tx.select().from(conversations).where().limit(1)        → [convRow]
//   2. tx.select().from(connectedPages).innerJoin().where().orderBy().limit(1) → [pageRow]
//   3. tx.insert(messages).values().returning()               → [insertedRow]
//   4. tx.update(messages).set().where()                       → void  (success path)
//   5. tx.update(conversations).set().where()                  → void  (success path)
//   6. tx.select()...limit(1) → [押した時点の受信] (repliedToInboundId 指定時)
//   7. tx.select()...limit(1) → [押した後のテキスト受信] (同上、null 指定時は 6 がこれ)
//   8. tx.update(aiDrafts).set().where()                       → void  (新しいテキストがないとき)
function buildTx(opts: {
  lastInboundAt?: Date | null
  pageExists?: boolean
  insertId?: string
  /** 006/010: 1 つ目の messages.update() (mid 書き戻し) で UNIQUE 違反を投げる */
  midWriteThrowsUnique?: boolean
  /** attribute 補正で claimed 行が返す ID */
  claimedRowId?: string
  /** #86: consumeDraft の select 結果 (3 回目以降の select を順に返す) */
  consumeSelects?: unknown[][]
}): TenantTx {
  const {
    lastInboundAt = LAST_INBOUND_AT,
    pageExists = true,
    insertId = MSG_ID,
    midWriteThrowsUnique = false,
    claimedRowId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    consumeSelects = [],
  } = opts

  const convRow  = { id: CONV_ID, customerPsid: PSID, lastInboundAt }
  const pageRow  = { pageAccessTokenEncrypted: Buffer.from('enc') }
  const insertedRow = { id: insertId, body: 'reply text', timestamp: new Date() }

  let selectCallCount = 0

  const makeSelectChain = () => {
    // Each call to tx.select() builds a fresh chain that tracks its call index.
    const callIndex = ++selectCallCount
    const chain: Record<string, unknown> = {}
    chain.from = vi.fn().mockReturnValue(chain)
    chain.innerJoin = vi.fn().mockReturnValue(chain)
    chain.orderBy = vi.fn().mockReturnValue(chain)
    chain.where = vi.fn().mockReturnValue(chain)
    chain.limit = vi.fn().mockImplementation(() => {
      if (callIndex === 1) return Promise.resolve([convRow])
      if (callIndex === 2 && pageExists) return Promise.resolve([pageRow])
      if (callIndex === 2 && !pageExists) return Promise.resolve([])
      if (callIndex >= 3) return Promise.resolve(consumeSelects[callIndex - 3] ?? [])
      return Promise.resolve([])
    })
    return chain
  }

  const insertChain: Record<string, unknown> = {}
  insertChain.values = vi.fn().mockReturnValue(insertChain)
  insertChain.returning = vi.fn().mockResolvedValue([insertedRow])

  // 006/010: update() は呼び出し順で切り替える。1 回目 (mid 書き戻し) だけ UNIQUE を投げ、
  // 補正パスの 2 回目は where().returning() で claimed 行を返す。
  let updateCallCount = 0
  const makeUpdateChain = () => {
    const idx = ++updateCallCount
    const chain: Record<string, unknown> = {}
    chain.set = vi.fn().mockReturnValue(chain)
    if (idx === 1 && midWriteThrowsUnique) {
      chain.where = vi.fn().mockReturnValue(
        Promise.reject({
          code: '23505',
          constraint_name: 'messages_meta_message_id_unique',
          message: 'duplicate key value violates unique constraint',
        }),
      )
    } else {
      chain.where = vi.fn().mockReturnValue({
        then: (resolve: (v: undefined) => void) => resolve(undefined),
        returning: vi.fn().mockResolvedValue([{ id: claimedRowId }]),
      })
    }
    return chain
  }

  const deleteChain: Record<string, unknown> = { where: vi.fn().mockResolvedValue(undefined) }

  return {
    select: vi.fn().mockImplementation(makeSelectChain),
    insert: vi.fn().mockReturnValue(insertChain),
    delete: vi.fn().mockReturnValue(deleteChain),
    update: vi.fn().mockImplementation(makeUpdateChain),
  } as unknown as TenantTx
}

describe('send-reply integration — handleSendReply', () => {
  it('success: inserts outbound message and returns sent status', async () => {
    server.use(
      http.post(META_SEND_URL, () =>
        HttpResponse.json({ message_id: 'mid_success_001', recipient_id: PSID }),
      ),
    )

    const mockTx = buildTx({})
    const result = await handleSendReply(mockTx, TENANT_ID, USER_ID, {
      conversationId: CONV_ID,
      body: 'reply text',
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.message.send_status).toBe('sent')
      expect(result.message.body).toBe('reply text')
    }
  })

  it('outside_window: rejects when last inbound > 24h ago', async () => {
    const mockTx = buildTx({ lastInboundAt: OLD_INBOUND_AT })
    const result = await handleSendReply(mockTx, TENANT_ID, USER_ID, {
      conversationId: CONV_ID,
      body: 'too late',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('outside_window')
  })

  it('no page: rejects when connected page not found', async () => {
    const mockTx = buildTx({ pageExists: false })
    const result = await handleSendReply(mockTx, TENANT_ID, USER_ID, {
      conversationId: CONV_ID,
      body: 'no page',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('validation_failed')
  })

  it('token_expired: maps Meta 190 error to token_expired', async () => {
    server.use(
      http.post(META_SEND_URL, () =>
        HttpResponse.json(
          { error: { code: 190, type: 'OAuthException', message: 'Invalid token' } },
          { status: 400 },
        ),
      ),
    )

    const mockTx = buildTx({})
    const result = await handleSendReply(mockTx, TENANT_ID, USER_ID, {
      conversationId: CONV_ID,
      body: 'expired token scenario',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('token_expired')
  })

  it('meta_error: maps Meta 5xx to meta_error', async () => {
    server.use(
      http.post(META_SEND_URL, () =>
        HttpResponse.json({ error: { code: 500 } }, { status: 500 }),
      ),
    )

    const mockTx = buildTx({})
    const result = await handleSendReply(mockTx, TENANT_ID, USER_ID, {
      conversationId: CONV_ID,
      body: '5xx scenario',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('meta_error')
  })

  it('null lastInboundAt: treats as outside_window', async () => {
    const mockTx = buildTx({ lastInboundAt: null })
    const result = await handleSendReply(mockTx, TENANT_ID, USER_ID, {
      conversationId: CONV_ID,
      body: 'no inbound yet',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toBe('outside_window')
  })
})

// 010 US2: text + image の 2 パーツ逐次送信
describe('send-reply integration — text + image parts', () => {
  const VALID_KEY = `${TENANT_ID}/${CONV_ID}/outbound/11111111-1111-4111-8111-111111111111/0`

  function capturedInserts(tx: TenantTx): Record<string, unknown>[] {
    // insert() は常に同じ insertChain を返すため values の呼び出しを読める
    const chain = (tx.insert as unknown as () => { values: { mock: { calls: unknown[][] } } })()
    return chain.values.mock.calls.map((c) => c[0] as Record<string, unknown>)
  }

  it('text+image both succeed: 2 行 INSERT (text→image) + parts 個別成功 + image 行に attachments JSONB', async () => {
    s3Mock.on(HeadObjectCommand).resolves({ ContentType: 'image/jpeg', ContentLength: 2048 })
    server.use(
      http.post(META_SEND_URL, async ({ request }) => {
        const b = (await request.json()) as { message?: { attachment?: unknown } }
        const mid = b.message?.attachment ? 'mid_img' : 'mid_text'
        return HttpResponse.json({ message_id: mid, recipient_id: PSID })
      }),
    )

    const mockTx = buildTx({})
    const result = await handleSendReply(mockTx, TENANT_ID, USER_ID, {
      conversationId: CONV_ID,
      body: 'here is the photo',
      attachment: { s3Key: VALID_KEY },
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.parts).toEqual([
        { kind: 'text', ok: true, error: undefined },
        { kind: 'image', ok: true, error: undefined },
      ])
    }

    const inserts = capturedInserts(mockTx)
    // 順序: text が先、image が後
    expect(inserts[0]).toMatchObject({ messageType: 'text', body: 'here is the photo' })
    expect(inserts[1]).toMatchObject({
      messageType: 'image',
      body: '',
      attachments: [{ index: 0, type: 'image', s3Key: VALID_KEY, contentType: 'image/jpeg', sizeBytes: 2048 }],
    })
  })

  // T023 (FR-012): fumireply が送信した画像行の echo が先着 → mid UNIQUE 衝突 →
  // tentative 行を DELETE して echo 行を claim。行が二重化しないことを確認。
  // (echo upsert 側が attachments を消さない不変は webhook handler.test.ts T022 で担保)
  it('T023: image 送信で echo 先着 → tentative 行 DELETE + echo 行 claim (二重化しない)', async () => {
    s3Mock.on(HeadObjectCommand).resolves({ ContentType: 'image/jpeg', ContentLength: 700 })
    server.use(
      http.post(META_SEND_URL, () => HttpResponse.json({ message_id: 'mid_echo_img', recipient_id: PSID })),
    )
    const ECHO_ROW = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})

    const mockTx = buildTx({ midWriteThrowsUnique: true, claimedRowId: ECHO_ROW })
    const result = await handleSendReply(mockTx, TENANT_ID, USER_ID, {
      conversationId: CONV_ID,
      body: '',
      attachment: { s3Key: VALID_KEY },
    })

    expect(result.ok).toBe(true)
    if (result.ok) expect(result.message.id).toBe(ECHO_ROW)
    // tentative 行を DELETE した
    expect((mockTx.delete as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBeGreaterThan(0)
    expect(
      infoSpy.mock.calls.some((c) => (c[0] as { event?: string })?.event === 'echo_send_attribution_recovered'),
    ).toBe(true)
    infoSpy.mockRestore()
  })

  it('text 成功 + image 失敗: ok=false / parts で個別成否 / text パーツは成功のまま', async () => {
    s3Mock.on(HeadObjectCommand).resolves({ ContentType: 'image/png', ContentLength: 500 })
    server.use(
      http.post(META_SEND_URL, async ({ request }) => {
        const b = (await request.json()) as { message?: { attachment?: unknown } }
        if (b.message?.attachment) {
          // 画像だけ 400 invalid_request → meta_error に写像
          return HttpResponse.json({ error: { code: 100 } }, { status: 400 })
        }
        return HttpResponse.json({ message_id: 'mid_text_ok', recipient_id: PSID })
      }),
    )

    const mockTx = buildTx({})
    const result = await handleSendReply(mockTx, TENANT_ID, USER_ID, {
      conversationId: CONV_ID,
      body: 'text ok image fails',
      attachment: { s3Key: VALID_KEY },
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toBe('meta_error') // 最初に失敗したパーツ = image
      expect(result.parts).toEqual([
        { kind: 'text', ok: true, error: undefined },
        { kind: 'image', ok: false, error: 'meta_error' },
      ])
    }
  })
})

// #86: 猶予中・送信中に届いた受信向けの下書きを、前の返信の送信成功で消さない
describe('send-reply integration — 送信成功時の下書きの破棄', () => {
  const PRESSED = '11111111-aaaa-4aaa-8aaa-111111111111' // 送信を押した時点の最新受信
  const attachment = { s3Key: `${TENANT_ID}/${CONV_ID}/outbound/11111111-1111-4111-8111-111111111111/0` }
  const pressedAt = [{ timestamp: new Date('2026-01-01T00:00:00Z') }]
  const newTextAt = [{ timestamp: new Date('2026-01-01T00:00:03Z') }]

  const paths = [
    { path: 'テキストのみ', extra: {}, imageFails: false, ok: true },
    { path: 'テキスト + 画像', extra: { attachment }, imageFails: false, ok: true },
    { path: '画像だけ失敗 (partial)', extra: { attachment }, imageFails: true, ok: false },
  ]
  // consumeSelects は consumeDraft の select 結果。押した後のテキスト受信があるときだけ残す
  const cases = [
    { name: '新しいテキストがあれば残す', snapshot: { repliedToInboundId: PRESSED }, selects: [pressedAt, newTextAt], dismissed: false },
    { name: '新着がなければ破棄する', snapshot: { repliedToInboundId: PRESSED }, selects: [pressedAt, []], dismissed: true },
    // 画像やスタンプだけの新着は、テキスト受信の検索で見つからないので破棄される
    { name: '画像だけの新着では破棄する', snapshot: { repliedToInboundId: PRESSED }, selects: [pressedAt, []], dismissed: true },
    { name: '受信がない状態で押した後にテキストが届いたら残す', snapshot: { repliedToInboundId: null }, selects: [newTextAt], dismissed: false },
    { name: 'フィールドの省略時は従来通り破棄する', snapshot: {}, selects: [], dismissed: true },
  ]

  it.each(paths.flatMap((p) => cases.map((c) => ({ ...p, ...c }))))(
    '$path: $name',
    async ({ extra, imageFails, ok, snapshot, selects, dismissed }) => {
      s3Mock.on(HeadObjectCommand).resolves({ ContentType: 'image/png', ContentLength: 500 })
      server.use(
        http.post(META_SEND_URL, async ({ request }) => {
          const b = (await request.json()) as { message?: { attachment?: unknown } }
          return b.message?.attachment && imageFails
            ? HttpResponse.json({ error: { code: 100 } }, { status: 400 })
            : HttpResponse.json({ message_id: 'mid_ok', recipient_id: PSID })
        }),
      )

      const mockTx = buildTx({ consumeSelects: selects })
      const result = await handleSendReply(mockTx, TENANT_ID, USER_ID, {
        conversationId: CONV_ID,
        body: 'reply text',
        ...extra,
        ...snapshot,
      })

      expect(result.ok).toBe(ok)
      const updated = vi.mocked(mockTx.update).mock.calls.map(([table]) => table as unknown)
      expect(updated.includes(aiDrafts)).toBe(dismissed)
      // 会話の行のロックを取ってから、比較と破棄をする
      expect(updated.includes(conversations)).toBe(true)
      if (dismissed) expect(updated.indexOf(conversations)).toBeLessThan(updated.indexOf(aiDrafts))
    },
  )

  // #86 低2件: 時刻を寄せるとき、失敗した画像の行も対象に含め、
  // テキスト → 画像の順に 1ms ずつずらして表示順を保つ
  it.each([
    { name: 'テキスト + 画像が両方成功', imageFails: false },
    { name: '画像だけ失敗 (partial)', imageFails: true },
  ])('$name: 新しいテキスト受信の直前に順序を保って寄せる', async ({ imageFails }) => {
    s3Mock.on(HeadObjectCommand).resolves({ ContentType: 'image/png', ContentLength: 500 })
    server.use(
      http.post(META_SEND_URL, async ({ request }) => {
        const b = (await request.json()) as { message?: { attachment?: unknown } }
        return b.message?.attachment && imageFails
          ? HttpResponse.json({ error: { code: 100 } }, { status: 400 })
          : HttpResponse.json({ message_id: 'mid_ok', recipient_id: PSID })
      }),
    )

    const mockTx = buildTx({ consumeSelects: [pressedAt, newTextAt] })
    await handleSendReply(mockTx, TENANT_ID, USER_ID, {
      conversationId: CONV_ID,
      body: 'reply text',
      attachment,
      repliedToInboundId: PRESSED,
    })

    // update チェーンの set() 呼び出しから timestamp だけの更新を拾う
    const updateMock = vi.mocked(mockTx.update)
    const adjustedTimestamps = updateMock.mock.results
      .flatMap((r) => (r.value as { set: { mock: { calls: unknown[][] } } }).set.mock.calls)
      .map(([values]) => values as { timestamp?: Date })
      .filter((v) => v.timestamp instanceof Date && Object.keys(v).length === 1)
      .map((v) => v.timestamp!.toISOString())
    expect(adjustedTimestamps).toEqual([
      '2026-01-01T00:00:02.998Z', // テキスト
      '2026-01-01T00:00:02.999Z', // 画像 (失敗した場合も含む)
    ])
    // 下書きは破棄されない
    const updated = updateMock.mock.calls.map(([table]) => table as unknown)
    expect(updated.includes(aiDrafts)).toBe(false)
  })
})
