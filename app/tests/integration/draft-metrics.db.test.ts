// @vitest-environment node
// 実際の Postgres で計測のハッシュ消去を確かめる (#129)。TEST_DATABASE_URL (データベースを
// 作れるロール) を指定したときだけ実行する (CI は指定して実行する)。
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npx vitest run db.test

import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const ADMIN_URL = process.env.TEST_DATABASE_URL
const MIGRATIONS = path.resolve(__dirname, '../../src/server/db/migrations')

const TENANT = 'aaaaaaaa-aaaa-4aaa-9aaa-aaaaaaaaaaaa'
const PAGE = 'cccccccc-cccc-4ccc-9ccc-cccccccccccc'
const CONV = 'bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb'
const CONV2 = 'bbbbbbbb-bbbb-4bbb-9bbb-000000000002'

describe.skipIf(!ADMIN_URL)('draft-metrics (実 DB)', () => {
  const name = `metrics_test_${Date.now()}`
  let admin: ReturnType<typeof postgres>
  let sql: ReturnType<typeof postgres>
  let service: typeof import('~/server/services/draft-metrics')
  let consume: typeof import('~/server/services/consume-draft')
  let dismiss: typeof import('~/server/services/dismiss-draft')
  let save: typeof import('~/routes/(app)/threads/$id/-lib/save-draft-body.server')
  let withTenant: typeof import('~/server/db/with-tenant').withTenant

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1 })
    await admin.unsafe(`create database ${name}`)
    const url = new URL(ADMIN_URL!)
    url.pathname = `/${name}`
    sql = postgres(url.toString(), { max: 1 })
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
    })) {
      vi.stubEnv(key, value)
    }
    service = await import('~/server/services/draft-metrics')
    consume = await import('~/server/services/consume-draft')
    dismiss = await import('~/server/services/dismiss-draft')
    save = await import('~/routes/(app)/threads/$id/-lib/save-draft-body.server')
    ;({ withTenant } = await import('~/server/db/with-tenant'))

    await sql`insert into tenants (id, slug, name, plan, status) values (${TENANT}, 't', 'T', 'free', 'active')`
    await sql`insert into connected_pages (id, tenant_id, page_id, page_name, page_access_token_encrypted, webhook_verify_token_ssm_key)
              values (${PAGE}, ${TENANT}, 'p', 'P', '\\x00', 'k')`
    await sql`insert into conversations (id, tenant_id, page_id, customer_psid) values (${CONV}, ${TENANT}, ${PAGE}, 'psid')`
    await sql`insert into conversations (id, tenant_id, page_id, customer_psid) values (${CONV2}, ${TENANT}, ${PAGE}, 'psid2')`
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    await sql?.end()
    await admin?.unsafe(`drop database if exists ${name} with (force)`)
    await admin?.end()
  })

  async function draft(status: string) {
    const [row] = await sql`insert into ai_drafts (tenant_id, conversation_id, status)
                            values (${TENANT}, ${CONV}, ${status}) returning id`
    return row.id as string
  }

  async function metric(draftId: string, outcome: string | null) {
    const [row] = await sql`insert into draft_metrics
      (tenant_id, conversation_id, draft_id, trigger_type, prompt_version, masking_version, draft_masked, fp_norm, fp_loose, fp_facts, outcome)
      values (${TENANT}, ${CONV}, ${draftId}, 'auto', 'p', 'm1', 'text', 'n', 'l', 'f', ${outcome}) returning id`
    return row.id as string
  }

  const hashed = async () =>
    (await sql`select id from draft_metrics where fp_norm is not null`).map((r) => r.id).sort()

  it('送れなくなった版のハッシュだけを消す', async () => {
    const old = await draft('dismissed')
    await metric(old, 'superseded')
    await metric(old, null) // 画面に出なかった最新版
    const next = await draft('ready') // 確定後に始まった生成
    const open = await metric(next, null)

    await service.clearDeadHashes(TENANT, CONV)

    expect(await hashed()).toEqual([open])
  })

  it('表示した版の送信を判定してから消す', async () => {
    await sql`delete from draft_metrics`
    await sql`delete from ai_drafts`
    const id = await draft('dismissed')
    const shown = await metric(id, null)
    const [msg] = await sql`insert into messages (tenant_id, conversation_id, direction, body, message_type, timestamp)
      values (${TENANT}, ${CONV}, 'outbound', 'hello', 'text', now()) returning id`

    await service.markSent({
      tenantId: TENANT,
      conversationId: CONV,
      id: shown,
      messageId: msg.id as string,
      body: 'hello',
    })
    await service.clearDeadHashes(TENANT, CONV)

    const [row] = await sql`select outcome, severity_auto, fp_norm from draft_metrics where id = ${shown}`
    expect(row).toMatchObject({ outcome: 'sent', severity_auto: 3, fp_norm: null })
  })
  it('failed の下書きがある状態で版の ID なしに送信しても、ハッシュを消す', async () => {
    await sql`delete from draft_metrics`
    await sql`delete from ai_drafts`
    await metric(await draft('failed'), null)

    await withTenant(TENANT, (tx) => consume.consumeDraft(tx, CONV))
    await service.clearDeadHashes(TENANT, CONV)

    expect(await hashed()).toEqual([])
    const [row] = await sql`select status from ai_drafts`
    expect(row.status).toBe('dismissed')
  })
  it('送信を押した後に新しい受信があれば、下書きを残す (#86)', async () => {
    await sql`delete from draft_metrics`
    await sql`delete from ai_drafts`
    await sql`delete from messages`
    const message = async (direction: string, time: string, type = 'text') =>
      (
        await sql`insert into messages (tenant_id, conversation_id, direction, body, message_type, timestamp)
          values (${TENANT}, ${CONV}, ${direction}, 'hi', ${type}, ${time}) returning id`
      )[0].id as string
    const pressed = await message('inbound', '2026-01-01T00:00:00Z')
    const run = (snapshot?: string | null, sentIds: string[] = []) =>
      withTenant(TENANT, (tx) => consume.consumeDraft(tx, CONV, snapshot, sentIds))
    const statuses = async () =>
      (await sql`select status from ai_drafts order by status`).map((r) => r.status)

    // 自分の返信は新しい受信ではない
    const reply = await message('outbound', '2026-01-01T00:00:05Z')
    await draft('ready')
    await draft('failed')
    await run(pressed)
    expect(await statuses()).toEqual(['dismissed', 'dismissed'])

    await sql`delete from ai_drafts`
    const newer = await message('inbound', '2026-01-01T00:00:03Z')
    const open = await metric(await draft('pending'), null)
    await run(pressed, [reply])
    await service.clearDeadHashes(TENANT, CONV)
    expect(await statuses()).toEqual(['pending'])
    expect(await hashed()).toEqual([open]) // 残した下書きの計測には触れない
    // ai-worker が未返信とみなせるよう、返信は新しいテキスト受信の直前に寄る
    const [replyRow] = await sql`select timestamp from messages where id = ${reply}`
    expect(new Date(replyRow.timestamp).toISOString()).toBe('2026-01-01T00:00:02.999Z')
    await run(null)
    expect(await statuses()).toEqual(['pending'])

    // 画像だけの新着では残さない (webhook は下書きに触れないため)
    await message('inbound', '2026-01-01T00:00:04Z', 'image')
    await run(newer, [reply])
    expect(await statuses()).toEqual(['dismissed'])
  })
  it('押した時点の最新受信が画像でも、その後のテキストで残す (#86)', async () => {
    await sql`delete from draft_metrics`
    await sql`delete from ai_drafts`
    await sql`delete from messages`
    const message = async (direction: string, time: string, type = 'text') =>
      (
        await sql`insert into messages (tenant_id, conversation_id, direction, body, message_type, timestamp)
          values (${TENANT}, ${CONV}, ${direction}, 'hi', ${type}, ${time}) returning id`
      )[0].id as string
    const pressedImage = await message('inbound', '2026-01-01T00:00:00Z', 'image')
    const reply = await message('outbound', '2026-01-01T00:00:05Z')
    const run = (snapshot: string) =>
      withTenant(TENANT, (tx) => consume.consumeDraft(tx, CONV, snapshot, [reply]))
    const status = async () => (await sql`select status from ai_drafts`)[0].status

    await draft('ready')
    await run(pressedImage)
    expect(await status()).toBe('dismissed')

    await sql`delete from ai_drafts`
    await message('inbound', '2026-01-01T00:00:03Z')
    await draft('pending')
    await run(pressedImage)
    expect(await status()).toBe('pending')
    const [replyRow] = await sql`select timestamp from messages where id = ${reply}`
    expect(new Date(replyRow.timestamp).toISOString()).toBe('2026-01-01T00:00:02.999Z')
  })
  it('見ている版が最新のときだけ下書きを破棄する (#135)', async () => {
    await sql`delete from draft_metrics`
    await sql`delete from ai_drafts`
    const id = await draft('ready')
    await sql`update ai_drafts set latency_ms = 100, completion_tokens = 5 where id = ${id}`
    const shown = { draftId: id, status: 'ready', version: '100:5' }
    const run = (value: typeof shown) =>
      withTenant(TENANT, (tx) => dismiss.dismissDraft(tx, CONV, value))
    const status = async () => (await sql`select status from ai_drafts where id = ${id}`)[0].status

    // 生成中、または同じ行に新しい版が書かれた場合は消さない
    await sql`update ai_drafts set status = 'pending' where id = ${id}`
    expect(await run(shown)).toBe(false)
    await sql`update ai_drafts set status = 'ready', latency_ms = 200 where id = ${id}`
    expect(await run(shown)).toBe(false)
    expect(await status()).toBe('ready')

    // 版の印が同じでも、計測の版が替わっていれば消さない
    const metric = async () =>
      (
        await sql`insert into draft_metrics
          (tenant_id, conversation_id, draft_id, trigger_type, prompt_version, masking_version)
          values (${TENANT}, ${CONV}, ${id}, 'auto', 'p', 'm1') returning id`
      )[0].id as string
    const old = await metric()
    const current = await metric()
    expect(await run({ ...shown, version: '200:5', metricId: old } as typeof shown)).toBe(false)
    // 画面の版に計測の版がなければ、見ていない生成とみなす (#140)
    expect(await run({ ...shown, version: '200:5' })).toBe(false)

    expect(await run({ ...shown, version: '200:5', metricId: current } as typeof shown)).toBe(true)
    expect(await status()).toBe('dismissed')
  })
  it('自動保存は、もとにした版が今も最新のときだけ書く (#140)', async () => {
    await sql`delete from draft_metrics`
    await sql`delete from ai_drafts`
    const id = await draft('ready')
    await sql`update ai_drafts set body = 'generated', latency_ms = 100, completion_tokens = 5 where id = ${id}`
    const expected = { draftId: id, version: '100:5' }
    const run = (body: string, value: typeof expected & { metricId?: string }) =>
      withTenant(TENANT, (tx) =>
        save.handleSaveDraftBody(tx, { conversationId: CONV, body, expected: value }),
      )
    const body = async () => (await sql`select body from ai_drafts where id = ${id}`)[0].body

    expect(await run('edited', expected)).toEqual({ ok: true, saved: true })
    // 同じ行に新しい版が書かれた後の、遅れた保存
    await sql`update ai_drafts set body = 'regenerated', latency_ms = 200 where id = ${id}`
    expect(await run('stale', expected)).toEqual({ ok: true, saved: false })
    // 版の印が偶然同じでも、計測の版が替わっていれば書かない
    const metricId = await metric(id, null)
    expect(await run('stale', { ...expected, version: '200:5' })).toEqual({ ok: true, saved: false })
    expect(await body()).toBe('regenerated')
    expect(await run('edited again', { ...expected, version: '200:5', metricId })).toEqual({
      ok: true,
      saved: true,
    })
    expect(await body()).toBe('edited again')
  })

  // 下書きの破棄と時刻の寄せが及ぶ範囲 (#161 H5)
  describe('consumeDraft の対象の範囲', () => {
    const T0 = '2026-01-01T00:00:00.000Z'
    const T2 = '2026-01-01T00:00:02.000Z'
    const T3 = '2026-01-01T00:00:03.000Z'
    const T5 = '2026-01-01T00:00:05.000Z'
    const T6 = '2026-01-01T00:00:06.000Z'
    const BEFORE_T3_2MS = '2026-01-01T00:00:02.998Z'
    const BEFORE_T3_1MS = '2026-01-01T00:00:02.999Z'

    beforeEach(async () => {
      await sql`delete from draft_metrics`
      await sql`delete from ai_drafts`
      await sql`delete from messages`
    })

    async function message(
      conversationId: string,
      direction: 'inbound' | 'outbound',
      time: string,
      id: string = randomUUID(),
    ) {
      await sql`insert into messages (id, tenant_id, conversation_id, direction, body, message_type, timestamp)
        values (${id}, ${TENANT}, ${conversationId}, ${direction}, 'hi', 'text', ${time})`
      return id
    }

    async function draftIn(conversationId: string, status: 'ready' | 'failed') {
      await sql`insert into ai_drafts (tenant_id, conversation_id, status)
        values (${TENANT}, ${conversationId}, ${status})`
    }

    const run = (snapshot?: string | null, sentIds: string[] = []) =>
      withTenant(TENANT, (tx) => consume.consumeDraft(tx, CONV, snapshot, sentIds))

    const statuses = async (conversationId: string) =>
      (await sql`select status from ai_drafts where conversation_id = ${conversationId}`)
        .map((r) => r.status as string)
        .sort()

    const timeOf = async (id: string) =>
      new Date((await sql`select timestamp from messages where id = ${id}`)[0].timestamp).toISOString()

    it('別の会話の下書きは破棄しない', async () => {
      for (const conversationId of [CONV, CONV2]) {
        await draftIn(conversationId, 'ready')
        await draftIn(conversationId, 'failed')
      }

      await run()

      expect(await statuses(CONV)).toEqual(['dismissed', 'dismissed'])
      expect(await statuses(CONV2)).toEqual(['failed', 'ready'])
    })

    it('別の会話の新しいテキスト受信は、残す理由にならない', async () => {
      const pressed = await message(CONV, 'inbound', T0)
      await message(CONV2, 'inbound', T3)
      await draftIn(CONV, 'ready')

      expect(await run(pressed)).toBeNull()
      expect(await statuses(CONV)).toEqual(['dismissed'])
    })

    it.each([
      ['大きければ下書きを残す', 'ffffffff-ffff-4fff-9fff-ffffffffffff', 'ready'],
      ['小さければ下書きを破棄する', '11111111-1111-4111-9111-111111111111', 'dismissed'],
    ])('同時刻の受信は、ID が%s', async (_label, otherId, expected) => {
      const pressed = await message(CONV, 'inbound', T0, '88888888-8888-4888-9888-888888888888')
      await message(CONV, 'inbound', T0, otherId)
      await draftIn(CONV, 'ready')

      await run(pressed)

      expect(await statuses(CONV)).toEqual([expected])
    })

    it('返信と新しい受信が同時刻でも、返信を直前に寄せる', async () => {
      const pressed = await message(CONV, 'inbound', T0)
      await message(CONV, 'inbound', T3)
      const reply = await message(CONV, 'outbound', T3)

      const result = await run(pressed, [reply])

      expect(await timeOf(reply)).toBe(BEFORE_T3_1MS)
      expect(result?.toISOString()).toBe(BEFORE_T3_1MS)
    })

    it('押した時点の受信が見つからなければ破棄する', async () => {
      await message(CONV, 'inbound', T3)
      const reply = await message(CONV, 'outbound', T5)
      await draftIn(CONV, 'ready')

      expect(await run(randomUUID(), [reply])).toBeNull()
      expect(await statuses(CONV)).toEqual(['dismissed'])
      expect(await timeOf(reply)).toBe(T5)
    })

    it('別の会話の受信 ID は、見つからない扱いにする', async () => {
      const otherPressed = await message(CONV2, 'inbound', T0)
      await message(CONV, 'inbound', T3)
      await draftIn(CONV, 'ready')

      expect(await run(otherPressed)).toBeNull()
      expect(await statuses(CONV)).toEqual(['dismissed'])
    })

    it('複数パーツは渡した順に 1ms ずつ寄せ、最後の時刻を返す', async () => {
      const pressed = await message(CONV, 'inbound', T0)
      await message(CONV, 'inbound', T3)
      const first = await message(CONV, 'outbound', T5)
      const second = await message(CONV, 'outbound', T6)

      const result = await run(pressed, [first, second])

      expect(await timeOf(first)).toBe(BEFORE_T3_2MS)
      expect(await timeOf(second)).toBe(BEFORE_T3_1MS)
      expect(result?.toISOString()).toBe(BEFORE_T3_1MS)
    })

    it('返信が新しい受信より前なら、時刻を変えない', async () => {
      const pressed = await message(CONV, 'inbound', T0)
      const reply = await message(CONV, 'outbound', T2)
      await message(CONV, 'inbound', T3)
      await draftIn(CONV, 'ready')

      expect(await run(pressed, [reply])).toBeNull()
      expect(await timeOf(reply)).toBe(T2)
      expect(await statuses(CONV)).toEqual(['ready'])
    })

    it('別の会話の行は寄せない', async () => {
      const pressed = await message(CONV, 'inbound', T0)
      await message(CONV, 'inbound', T3)
      const otherReply = await message(CONV2, 'outbound', T5)
      const reply = await message(CONV, 'outbound', T5)

      await run(pressed, [otherReply, reply])

      expect(await timeOf(otherReply)).toBe(T5)
      expect(await timeOf(reply)).toBe(BEFORE_T3_1MS)
    })
  })
})
