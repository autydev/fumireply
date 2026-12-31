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
import { decryptToken, getMasterKey } from '~/server/services/crypto'
import { getAttachmentUrl } from '~/server/services/media-url'
import { maybeEnqueueSummaryJob } from '~/server/services/summary-trigger'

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

const PAGE2 = 'cccccccc-cccc-4ccc-9ccc-ccccccccccc2'
const CONV2 = 'bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbb2'
const META_URL = 'https://graph.facebook.com/v27.0/me/messages'
const DAY_MS = 24 * 60 * 60 * 1000

type Send = (args: unknown) => Promise<{ ok: boolean }>
type MetaCall = { token: string | null; psid: string; isImage: boolean }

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
    // 宛先と token の取り違えを見分けるための、2 つ目のページと会話
    await sql`insert into connected_pages (id, tenant_id, page_id, page_name, page_access_token_encrypted, webhook_verify_token_ssm_key)
              values (${PAGE2}, ${TENANT}, 'p2', 'P2', '\\x02', 'k')`
    await sql`insert into conversations (id, tenant_id, page_id, customer_psid, last_inbound_at)
              values (${CONV2}, ${TENANT}, ${PAGE2}, 'psid2', now())`
    // 初回は DB の作成とモジュールの読み込みに 10 秒以上かかることがある
  }, 60_000)

  beforeEach(async () => {
    server.resetHandlers()
    s3Mock.reset()
    await sql`delete from draft_metrics`
    await sql`delete from ai_drafts`
    await sql`delete from messages`
    await sql`update conversations set last_inbound_at = now(), last_message_at = null`
    await sql`update connected_pages set is_active = true`
    vi.restoreAllMocks()
    vi.mocked(getMasterKey).mockReset().mockResolvedValue(Buffer.alloc(32))
    // 暗号文ごとに違う token を返し、どのページの token を使ったかを区別する
    vi.mocked(decryptToken).mockReset().mockImplementation((blob) => `token-${blob.toString('hex')}`)
    vi.mocked(getAttachmentUrl).mockReset().mockResolvedValue('https://example.com/image.png')
    vi.mocked(maybeEnqueueSummaryJob).mockReset()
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

  const outboundKey = (conversationId: string) =>
    `${TENANT}/${conversationId}/outbound/eeeeeeee-eeee-4eee-9eee-eeeeeeeeeeee/0`

  // 送信する。image を指定すると、その会話の画像を添付する。
  function reply(
    opts: {
      conversationId?: string
      body?: string
      image?: boolean
      draftMetricId?: string
      repliedToInboundId?: string
    } = {},
  ) {
    const { conversationId = CONV, body = 'reply text', image = false, draftMetricId, repliedToInboundId } = opts
    return send({
      data: {
        conversationId,
        body,
        draftMetricId,
        repliedToInboundId,
        ...(image ? { attachment: { s3Key: outboundKey(conversationId) } } : {}),
      },
      context: { user: { tenantId: TENANT, id: USER } },
    })
  }

  // Meta へのリクエストを記録する。fail が 400 のエラーコードを返した呼び出しは拒否される。
  function meta(fail: (call: MetaCall) => number | undefined = () => undefined) {
    const calls: MetaCall[] = []
    let sent = 0 // mid は一意。calls を消しても番号は戻さない
    server.use(
      http.post(META_URL, async ({ request }) => {
        const json = (await request.json()) as { recipient: { id: string }; message: { attachment?: unknown } }
        const call = {
          token: new URL(request.url).searchParams.get('access_token'),
          psid: json.recipient.id,
          isImage: json.message.attachment !== undefined,
        }
        calls.push(call)
        const code = fail(call)
        return code === undefined
          ? HttpResponse.json({ message_id: `mid_${++sent}`, recipient_id: call.psid })
          : HttpResponse.json({ error: { code } }, { status: 400 })
      }),
    )
    return calls
  }

  function headOk() {
    s3Mock.on(HeadObjectCommand).resolves({ ContentType: 'image/png', ContentLength: 500 })
  }

  const allMessages = () =>
    sql`select id, conversation_id, direction, message_type, send_status, send_error, meta_message_id, sent_by_auth_uid
        from messages order by timestamp, id`

  const conversation = async (id: string) =>
    (await sql`select * from conversations where id = ${id}`)[0]

  async function readyDraft() {
    const [row] = await sql`insert into ai_drafts (tenant_id, conversation_id, status, body)
      values (${TENANT}, ${CONV}, 'ready', 'draft') returning id`
    return row.id as string
  }

  const draftStatus = async () => (await sql`select status from ai_drafts`)[0].status as string

  async function expectNothingSent(calls: MetaCall[]) {
    expect(await allMessages()).toHaveLength(0)
    expect(calls).toHaveLength(0)
  }

  const withAndWithoutImage = [
    { kind: 'テキストだけ', image: false },
    { kind: '画像つき', image: true },
  ]

  describe('テキストだけの送信', () => {
    it('A1: 成功したら送信済みにし、下書きを破棄する', async () => {
      meta()
      await readyDraft()
      const startedAt = Date.now()

      const result = await reply()

      expect(result).toMatchObject({ ok: true, message: { send_status: 'sent' } })
      const rows = await allMessages()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        direction: 'outbound',
        send_status: 'sent',
        meta_message_id: 'mid_1',
        sent_by_auth_uid: USER,
      })
      const conv = await conversation(CONV)
      expect(conv.last_message_at.getTime()).toBeGreaterThanOrEqual(startedAt)
      expect(await draftStatus()).toBe('dismissed')
      expect(maybeEnqueueSummaryJob).toHaveBeenCalledTimes(1)
      expect(maybeEnqueueSummaryJob).toHaveBeenCalledWith(CONV, TENANT)
    })

    // 会話の条件が外れても偶然正しい行が返らないように、同じ会話へ 2 回ずつ続けて送る
    // (更新した行は読み出し順の後ろに回るので、交互に送ると見逃すことがある)
    it.each(withAndWithoutImage)(
      'A2: 指定した会話の顧客へ、その会話のページの token で送る ($kind)',
      async ({ image }) => {
        headOk()
        const calls = meta()
        const targets = [
          { id: CONV, other: CONV2, token: 'token-00', psid: 'psid' },
          { id: CONV2, other: CONV, token: 'token-02', psid: 'psid2' },
        ]
        for (const target of targets) {
          const otherRows = await sql`select * from messages where conversation_id = ${target.other} order by id`
          const otherConv = await conversation(target.other)
          for (let i = 0; i < 2; i++) {
            calls.length = 0

            expect((await reply({ conversationId: target.id, body: 'hello', image })).ok).toBe(true)

            expect(calls).toHaveLength(image ? 2 : 1)
            for (const call of calls) {
              expect(call).toMatchObject({ token: target.token, psid: target.psid })
            }
          }
          const after = await sql`select * from messages where conversation_id = ${target.other} order by id`
          expect(after).toEqual(otherRows)
          expect((await conversation(target.other)).last_message_at).toEqual(otherConv.last_message_at)
        }
      },
    )

    it.each(withAndWithoutImage)(
      'A3: 復元されていないプレースホルダーがあれば送らない ($kind)',
      async ({ image }) => {
        headOk()
        const calls = meta()

        const result = await reply({ body: 'ship to ⟦ADDRESS_1⟧', image })

        expect(result).toEqual({ ok: false, error: 'validation_failed', details: 'unrestored_placeholder' })
        await expectNothingSent(calls)
      },
    )

    describe.each(withAndWithoutImage)('A4: 24 時間の境界 ($kind)', ({ image }) => {
      it.each([
        { name: '24 時間 − 1ms は送信する', age: DAY_MS - 1, sends: true },
        { name: 'ちょうど 24 時間は送らない', age: DAY_MS, sends: false },
        { name: '受信がなければ送らない', age: null, sends: false },
      ])('$name', async ({ age, sends }) => {
        headOk()
        const calls = meta()
        const now = Date.now()
        const lastInboundAt = age === null ? null : new Date(now - age).toISOString()
        await sql`update conversations set last_inbound_at = ${lastInboundAt} where id = ${CONV}`
        vi.spyOn(Date, 'now').mockReturnValue(now)

        const result = await reply({ image })

        if (sends) {
          expect(result.ok).toBe(true)
          expect(calls).toHaveLength(image ? 2 : 1)
        } else {
          expect(result).toEqual({ ok: false, error: 'outside_window' })
          await expectNothingSent(calls)
        }
      })
    })

    describe.each(withAndWithoutImage)('A5: 会話かページが使えなければ送らない ($kind)', ({ image }) => {
      it('存在しない会話', async () => {
        headOk()
        const calls = meta()

        const result = await reply({ conversationId: 'bbbbbbbb-bbbb-4bbb-9bbb-000000000000', image })

        expect(result).toMatchObject({ ok: false, error: 'validation_failed' })
        await expectNothingSent(calls)
      })

      it('無効なページ', async () => {
        headOk()
        const calls = meta()
        await sql`update connected_pages set is_active = false where id = ${PAGE}`

        const result = await reply({ image })

        expect(result).toMatchObject({ ok: false, error: 'validation_failed' })
        await expectNothingSent(calls)
      })
    })

    it.each([
      {
        name: 'getMasterKey',
        breakIt: () => {
          vi.mocked(getMasterKey).mockRejectedValue(new Error('ssm down'))
        },
      },
      {
        name: 'decryptToken',
        breakIt: () => {
          vi.mocked(decryptToken).mockImplementation(() => {
            throw new Error('bad tag')
          })
        },
      },
    ])('A6: $name が失敗したら、行を failed にする', async ({ breakIt }) => {
      const calls = meta()
      await readyDraft()
      breakIt()

      const result = await reply()

      expect(result).toEqual({ ok: false, error: 'meta_error' })
      const rows = await allMessages()
      expect(rows.map((r) => [r.send_status, r.send_error])).toEqual([['failed', 'meta_error']])
      expect(calls).toHaveLength(0)
      expect(await draftStatus()).toBe('ready')
    })

    it.each([
      { code: 190, error: 'token_expired' },
      { code: 100, error: 'meta_error' },
    ])('A7: Meta が code $code で拒否したら、$error を記録して下書きを残す', async ({ code, error }) => {
      meta(() => code)
      await readyDraft()

      const result = await reply()

      expect(result).toEqual({ ok: false, error })
      const rows = await allMessages()
      expect(rows.map((r) => [r.send_status, r.send_error])).toEqual([['failed', error]])
      expect(await draftStatus()).toBe('ready')
      expect(maybeEnqueueSummaryJob).not.toHaveBeenCalled()
    })
  })

  describe('画像つきの送信', () => {
    it('A8: 復号に失敗したら行を作らない', async () => {
      headOk()
      const calls = meta()
      vi.mocked(decryptToken).mockImplementation(() => {
        throw new Error('bad tag')
      })

      const result = await reply({ image: true })

      expect(result).toEqual({ ok: false, error: 'meta_error' })
      await expectNothingSent(calls)
    })

    it('A9: 別の会話の s3Key は拒否する', async () => {
      headOk()
      const calls = meta()

      const result = await send({
        data: { conversationId: CONV, body: 'reply text', attachment: { s3Key: outboundKey(CONV2) } },
        context: { user: { tenantId: TENANT, id: USER } },
      })

      expect(result).toEqual({ ok: false, error: 'validation_failed' })
      expect(s3Mock.calls()).toHaveLength(0)
      await expectNothingSent(calls)
    })

    it('A10: 画像 URL の発行が例外になったら、画像の行だけ failed にする', async () => {
      headOk()
      const calls = meta()
      vi.mocked(getAttachmentUrl).mockRejectedValue(new Error('presign failed'))

      const result = await reply({ image: true })

      expect(result).toMatchObject({
        ok: false,
        error: 'meta_error',
        parts: [
          { kind: 'text', ok: true },
          { kind: 'image', ok: false, error: 'meta_error' },
        ],
      })
      const rows = await allMessages()
      expect(rows.map((r) => [r.message_type, r.send_status])).toEqual([
        ['text', 'sent'],
        ['image', 'failed'],
      ])
      expect(calls).toHaveLength(1)
    })

    it('A11: 両方失敗したら、会話と下書きに触れない', async () => {
      headOk()
      const calls = meta(() => 100)
      await readyDraft()

      const result = await reply({ image: true })

      expect(result).toMatchObject({ ok: false, error: 'meta_error' })
      expect(calls).toHaveLength(2)
      expect((await allMessages()).map((r) => r.send_status)).toEqual(['failed', 'failed'])
      expect((await conversation(CONV)).last_message_at).toBeNull()
      expect(await draftStatus()).toBe('ready')
      expect(maybeEnqueueSummaryJob).not.toHaveBeenCalled()
    })
  })

  describe('計測の呼び分け', () => {
    // 画面に出した下書きと、その未確定の計測行を作る
    async function openMetric() {
      const draftId = await readyDraft()
      const [row] = await sql`insert into draft_metrics
        (tenant_id, conversation_id, draft_id, trigger_type, prompt_version, masking_version, fp_norm, fp_loose, fp_facts)
        values (${TENANT}, ${CONV}, ${draftId}, 'auto', 'p1', 'm1', 'norm', 'loose', 'facts') returning id`
      return row.id as string
    }

    const metric = async () =>
      (await sql`select outcome, sent_message_id, fp_norm, fp_loose, fp_facts from draft_metrics`)[0]

    const cleared = { fp_norm: null, fp_loose: null, fp_facts: null }

    it.each([
      { name: 'テキストだけ', image: false, imageFails: false },
      { name: '両方成功', image: true, imageFails: false },
      { name: '画像だけ失敗', image: true, imageFails: true },
    ])('A12: 本文を送れたら sent ($name)', async ({ image, imageFails }) => {
      headOk()
      meta((call) => (imageFails && call.isImage ? 100 : undefined))
      const draftMetricId = await openMetric()

      const result = await reply({ image, draftMetricId })

      expect(result.ok).toBe(!imageFails)
      const [text] = await sql`select id from messages where message_type = 'text'`
      expect(await metric()).toEqual({ outcome: 'sent', sent_message_id: text.id, ...cleared })
    })

    it('A13: 画像だけの送信は discarded', async () => {
      headOk()
      meta()
      const draftMetricId = await openMetric()

      expect((await reply({ body: '', image: true, draftMetricId })).ok).toBe(true)

      expect(await metric()).toEqual({ outcome: 'discarded', sent_message_id: null, ...cleared })
    })

    it('A14: 本文の送信に失敗したら確定しない', async () => {
      headOk()
      meta((call) => (call.isImage ? undefined : 100))
      const draftMetricId = await openMetric()

      expect((await reply({ image: true, draftMetricId })).ok).toBe(false)

      expect(await metric()).toEqual({
        outcome: null,
        sent_message_id: null,
        fp_norm: 'norm',
        fp_loose: 'loose',
        fp_facts: 'facts',
      })
    })
  })

  describe('echo の先着', () => {
    // #166: 送信結果を書き戻す前に、webhook が同じ mid の echo を取り込む
    // Meta が応答する前に echo の行を commit する。作る列は webhook の echo の INSERT に合わせる
    function echoArrivesFirst() {
      const echoes: { id: string; type: string }[] = []
      server.use(
        http.post(META_URL, async ({ request }) => {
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

    const outboundRows = () =>
      sql`select id, message_type, send_status, sent_by_auth_uid from messages
          where direction = 'outbound' order by timestamp, id`

    it.each([
      { name: 'テキストだけ', data: {}, types: ['text'] },
      { name: '画像だけ', data: { body: '', image: true }, types: ['image'] },
      { name: 'テキスト + 画像', data: { image: true }, types: ['text', 'image'] },
    ])('$name: echo が先着しても成功し、echo の行だけが残る', async ({ data, types }) => {
      const pressed = await inbound(new Date(Date.now() - 60_000))
      await readyDraft()
      headOk()
      const echoes = echoArrivesFirst()

      const result = await reply({ ...data, repliedToInboundId: pressed })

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
        http.post(META_URL, async () => {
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
        const result = await reply()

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
      { name: 'テキスト + 画像', data: { image: true } },
    ])('$name: echo が先着したとき、計測は echo の行を指す', async ({ data }) => {
      const draftId = await readyDraft()
      const [metric] = await sql`insert into draft_metrics
        (tenant_id, conversation_id, draft_id, trigger_type, prompt_version, masking_version, draft_masked, fp_norm, fp_loose, fp_facts)
        values (${TENANT}, ${CONV}, ${draftId}, 'auto', 'p', 'm1', 'text', 'n', 'l', 'f') returning id`
      headOk()
      const echoes = echoArrivesFirst()

      const result = await reply({ ...data, draftMetricId: metric.id as string })

      expect(result.ok).toBe(true)
      const [row] = await sql`select outcome, sent_message_id from draft_metrics`
      expect([row.outcome, row.sent_message_id]).toEqual(['sent', echoes[0].id])
    })

    it.each([
      { name: 'テキストだけ', data: {} },
      { name: 'テキスト + 画像', data: { image: true } },
    ])('$name: meta_message_id の重複以外の DB エラーは例外にする', async ({ data }) => {
      await sql`alter table messages add constraint test_reject_sent check (send_status <> 'sent')`
      try {
        headOk()
        server.use(
          http.post(META_URL, () =>
            HttpResponse.json({ message_id: 'mid_reject', recipient_id: 'psid' }),
          ),
        )

        await expect(reply(data)).rejects.toMatchObject({ cause: { code: '23514' } })
      } finally {
        await sql`alter table messages drop constraint test_reject_sent`
      }
    })
  })
})
