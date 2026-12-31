// @vitest-environment node
// 本番の送信経路 (sendReplyFn) を実際の Postgres で確かめる (#86)。TEST_DATABASE_URL を
// 指定したときだけ実行する (CI は指定して実行する)。
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npx vitest run db.test

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'
import { http, HttpResponse } from 'msw'
import { setupServer } from 'msw/node'
import postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// createServerFn を外して、handler を直接呼べるようにする
vi.mock('@tanstack/react-start', () => ({
  createServerFn: () => {
    const builder = {
      middleware: () => builder,
      inputValidator: () => builder,
      handler: (fn: unknown) => fn,
    }
    return builder
  },
}))
vi.mock('~/server/middleware/auth-middleware', () => ({ authMiddleware: {} }))
vi.mock('~/server/services/crypto', () => ({
  getMasterKey: vi.fn().mockResolvedValue(Buffer.alloc(32)),
  decryptToken: vi.fn().mockReturnValue('page-access-token'),
}))
vi.mock('~/server/services/media-url', () => ({
  getAttachmentUrl: vi.fn().mockResolvedValue('https://example.com/image.png'),
}))
vi.mock('~/server/services/summary-trigger', () => ({ maybeEnqueueSummaryJob: vi.fn() }))

const ADMIN_URL = process.env.TEST_DATABASE_URL
const MIGRATIONS = path.resolve(__dirname, '../../src/server/db/migrations')

const TENANT = 'aaaaaaaa-aaaa-4aaa-9aaa-aaaaaaaaaaaa'
const USER = 'dddddddd-dddd-4ddd-9ddd-dddddddddddd'
const PAGE = 'cccccccc-cccc-4ccc-9ccc-cccccccccccc'
const CONV = 'bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb'

type Send = (args: unknown) => Promise<{ ok: boolean }>

describe.skipIf(!ADMIN_URL)('sendReplyFn (実 DB)', () => {
  const name = `send_reply_test_${Date.now()}`
  const s3Mock = mockClient(S3Client)
  const server = setupServer()
  let admin: ReturnType<typeof postgres>
  let sql: ReturnType<typeof postgres>
  let send: Send
  let dbUrl: string

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1 })
    await admin.unsafe(`create database ${name}`)
    const url = new URL(ADMIN_URL!)
    url.pathname = `/${name}`
    dbUrl = url.toString()
    sql = postgres(dbUrl, { max: 1 })
    for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      await sql.unsafe(readFileSync(path.join(MIGRATIONS, file), 'utf8'))
    }
    for (const [key, value] of Object.entries({
      DATABASE_URL: url.toString(),
      DATABASE_URL_SERVICE_ROLE: url.toString(),
      SUPABASE_URL: 'https://test.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: 'test',
      SUPABASE_SECRET_KEY: 'test',
      META_APP_ID: 'test',
      META_APP_SECRET_SSM_KEY: '/test',
      WEBHOOK_VERIFY_TOKEN_SSM_KEY: '/test',
      ANTHROPIC_API_KEY_SSM_KEY: '/test',
      AWS_REGION: 'ap-northeast-1',
      MEDIA_BUCKET_NAME: 'test-media-bucket',
    })) {
      vi.stubEnv(key, value)
    }
    server.listen({ onUnhandledRequest: 'error' })
    const fn = await import('~/routes/(app)/threads/$id/-lib/send-reply.fn')
    send = fn.sendReplyFn as unknown as Send

    await sql`insert into tenants (id, slug, name, plan, status) values (${TENANT}, 't', 'T', 'free', 'active')`
    await sql`insert into connected_pages (id, tenant_id, page_id, page_name, page_access_token_encrypted, webhook_verify_token_ssm_key)
              values (${PAGE}, ${TENANT}, 'p', 'P', '\\x00', 'k')`
    await sql`insert into conversations (id, tenant_id, page_id, customer_psid, last_inbound_at)
              values (${CONV}, ${TENANT}, ${PAGE}, 'psid', now())`
  })

  beforeEach(async () => {
    server.resetHandlers()
    s3Mock.reset()
    await sql`delete from draft_metrics`
    await sql`delete from ai_drafts`
    await sql`delete from messages`
  })

  afterAll(async () => {
    server.close()
    s3Mock.restore()
    vi.unstubAllEnvs()
    await sql?.end()
    await admin?.unsafe(`drop database if exists ${name} with (force)`)
    await admin?.end()
  })

  async function inbound(time: Date) {
    const [row] = await sql`insert into messages (tenant_id, conversation_id, direction, body, message_type, timestamp)
      values (${TENANT}, ${CONV}, 'inbound', 'hi', 'text', ${time.toISOString()}) returning id`
    return row.id as string
  }

  // 同時刻だと順序が id (乱数) で決まるので、繰り返して偶然の成功を除く
  it.each([
    { name: '両方成功', imageFails: false },
    { name: '画像だけ失敗', imageFails: true },
  ])(
    '$name: 猶予中のテキスト受信より前に、テキスト → 画像の順で記録する',
    async ({ imageFails }) => {
      for (let i = 0; i < 10; i++) {
        await sql`delete from ai_drafts`
        await sql`delete from messages`
        const pressed = await inbound(new Date(Date.now() - 60_000))
        await sql`insert into ai_drafts (tenant_id, conversation_id, status) values (${TENANT}, ${CONV}, 'pending')`

        let newInboundId = ''
        // 送信を押してから outbound 行を作るまでの間に、新しいテキストが届く
        s3Mock.on(HeadObjectCommand).callsFake(async () => {
          newInboundId = await inbound(new Date(Date.now() - 5))
          return { ContentType: 'image/png', ContentLength: 500 }
        })
        let call = 0
        server.use(
          http.post('https://graph.facebook.com/v27.0/me/messages', () => {
            call += 1
            return call === 2 && imageFails
              ? HttpResponse.json({ error: { code: 100 } }, { status: 400 })
              : HttpResponse.json({ message_id: `mid_${i}_${call}_${imageFails}`, recipient_id: 'psid' })
          }),
        )

        const result = await send({
          data: {
            conversationId: CONV,
            body: 'reply text',
            attachment: { s3Key: `${TENANT}/${CONV}/outbound/eeeeeeee-eeee-4eee-9eee-eeeeeeeeeeee/0` },
            repliedToInboundId: pressed,
          },
          context: { user: { tenantId: TENANT, id: USER } },
        })
        expect(result.ok).toBe(!imageFails)

        const rows = await sql`select id, direction, message_type, send_status from messages order by timestamp, id`
        expect(rows.map((r) => [r.direction, r.message_type, r.send_status])).toEqual([
          ['inbound', 'text', null],
          ['outbound', 'text', 'sent'],
          ['outbound', 'image', imageFails ? 'failed' : 'sent'],
          ['inbound', 'text', null],
        ])
        // 新しい受信が最後の outbound より後 = ai-worker が未返信とみなす
        expect(rows.at(-1)!.id).toBe(newInboundId)
        const [draft] = await sql`select status from ai_drafts`
        expect(draft.status).toBe('pending')
      }
    },
  )

  // #166: 送信結果を書き戻す前に、webhook が同じ mid の echo を取り込む
  const ATTACHMENT = {
    s3Key: `${TENANT}/${CONV}/outbound/eeeeeeee-eeee-4eee-9eee-eeeeeeeeeeee/0`,
  }

  // Meta が応答する前に echo の行を commit する。作る列は webhook の echo の INSERT に合わせる
  function echoArrivesFirst() {
    const echoes: { id: string; type: string }[] = []
    server.use(
      http.post('https://graph.facebook.com/v27.0/me/messages', async ({ request }) => {
        const { message } = (await request.json()) as { message: { text?: string } }
        const type = message.text === undefined ? 'image' : 'text'
        const mid = `mid_echo_${echoes.length}_${type}`
        const [row] = await sql`insert into messages
          (tenant_id, conversation_id, direction, meta_message_id, body, message_type, timestamp, send_status)
          values (${TENANT}, ${CONV}, 'outbound', ${mid}, ${message.text ?? ''}, ${type}, ${new Date().toISOString()}, 'sent')
          returning id`
        echoes.push({ id: row.id as string, type })
        return HttpResponse.json({ message_id: mid, recipient_id: 'psid' })
      }),
    )
    return echoes
  }

  async function readyDraft() {
    const [row] = await sql`insert into ai_drafts (tenant_id, conversation_id, status, body)
      values (${TENANT}, ${CONV}, 'ready', 'draft') returning id`
    return row.id as string
  }

  const outboundRows = () =>
    sql`select id, message_type, send_status, sent_by_auth_uid from messages
        where direction = 'outbound' order by timestamp, id`

  const sendReply = (data: Record<string, unknown>) =>
    send({
      data: { conversationId: CONV, body: 'reply text', ...data },
      context: { user: { tenantId: TENANT, id: USER } },
    })

  const mockImageUpload = () =>
    s3Mock.on(HeadObjectCommand).resolves({ ContentType: 'image/png', ContentLength: 500 })

  it.each([
    { name: 'テキストだけ', data: {}, types: ['text'] },
    { name: 'テキスト + 画像', data: { attachment: ATTACHMENT }, types: ['text', 'image'] },
  ])('$name: echo が先着しても成功し、echo の行だけが残る', async ({ data, types }) => {
    const pressed = await inbound(new Date(Date.now() - 60_000))
    await readyDraft()
    mockImageUpload()
    const echoes = echoArrivesFirst()

    const result = await sendReply({ ...data, repliedToInboundId: pressed })

    expect(result.ok).toBe(true)
    // Meta への送信回数
    expect(echoes.map((e) => e.type)).toEqual(types)
    const rows = await outboundRows()
    expect(rows.map((r) => [r.id, r.message_type, r.send_status, r.sent_by_auth_uid])).toEqual(
      echoes.map((e) => [e.id, e.type, 'sent', USER]),
    )
    const [draft] = await sql`select status from ai_drafts`
    expect(draft.status).toBe('dismissed')
  })

  // #166: webhook は conversations → messages の順にロックする。送信側が逆順だとデッドロックする
  it('テキストだけ: echo の取り込みと書き戻しが同時でもデッドロックしない', async () => {
    const webhook = postgres(dbUrl, { max: 1 })
    const mid = 'mid_concurrent_echo'

    async function senderIsWaitingForLock() {
      for (let i = 0; i < 200; i++) {
        const waiting = await admin`select 1 from pg_stat_activity
          where datname = ${name} and wait_event_type = 'Lock'`
        if (waiting.length > 0) return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error('送信側がロック待ちにならなかった')
    }

    let echo: Promise<string> | undefined
    server.use(
      http.post('https://graph.facebook.com/v27.0/me/messages', async () => {
        let locked!: () => void
        const conversationLocked = new Promise<void>((resolve) => (locked = resolve))
        // webhook の echo の処理と同じ順: conversations の upsert → messages の INSERT
        echo = webhook.begin(async (tx) => {
          await tx`insert into conversations (tenant_id, page_id, customer_psid) values (${TENANT}, ${PAGE}, 'psid')
            on conflict (page_id, customer_psid) do update set customer_psid = excluded.customer_psid`
          locked()
          await senderIsWaitingForLock()
          const [row] = await tx`insert into messages
            (tenant_id, conversation_id, direction, meta_message_id, body, message_type, timestamp, send_status)
            values (${TENANT}, ${CONV}, 'outbound', ${mid}, 'reply text', 'text', ${new Date().toISOString()}, 'sent')
            on conflict do nothing returning id`
          return row.id as string
        }) as Promise<string>
        await conversationLocked
        return HttpResponse.json({ message_id: mid, recipient_id: 'psid' })
      }),
    )

    try {
      const result = await sendReply({})

      expect(result.ok).toBe(true)
      const echoId = await echo
      const rows = await outboundRows()
      expect(rows.map((r) => [r.id, r.send_status, r.sent_by_auth_uid])).toEqual([[echoId, 'sent', USER]])
    } finally {
      await echo?.catch(() => {})
      await webhook.end()
    }
  })

  it.each([
    { name: 'テキストだけ', data: {} },
    { name: 'テキスト + 画像', data: { attachment: ATTACHMENT } },
  ])('$name: echo が先着したとき、計測は echo の行を指す',async ({ data }) => {
    const draftId = await readyDraft()
    const [metric] = await sql`insert into draft_metrics
      (tenant_id, conversation_id, draft_id, trigger_type, prompt_version, masking_version, draft_masked, fp_norm, fp_loose, fp_facts)
      values (${TENANT}, ${CONV}, ${draftId}, 'auto', 'p', 'm1', 'text', 'n', 'l', 'f') returning id`
    mockImageUpload()
    const echoes = echoArrivesFirst()

    const result = await sendReply({ ...data, draftMetricId: metric.id as string })

    expect(result.ok).toBe(true)
    const [row] = await sql`select outcome, sent_message_id from draft_metrics`
    expect([row.outcome, row.sent_message_id]).toEqual(['sent', echoes[0].id])
  })

  it.each([
    { name: 'テキストだけ', data: {} },
    { name: 'テキスト + 画像', data: { attachment: ATTACHMENT } },
  ])('$name: meta_message_id の重複以外の DB エラーは例外にする', async ({ data }) => {
    await sql`alter table messages add constraint test_reject_sent check (send_status <> 'sent')`
    try {
      mockImageUpload()
      server.use(
        http.post('https://graph.facebook.com/v27.0/me/messages', () =>
          HttpResponse.json({ message_id: 'mid_reject', recipient_id: 'psid' }),
        ),
      )

      await expect(sendReply(data)).rejects.toMatchObject({ cause: { code: '23514' } })
    } finally {
      await sql`alter table messages drop constraint test_reject_sent`
    }
  })
})
