// 実際の Postgres で下書き生成を確かめる (#127)。TEST_DATABASE_URL (データベースを作れる
// ロール) を指定したときだけ実行する。
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { SQSEvent } from 'aws-lambda'
import postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const ADMIN_URL = process.env.TEST_DATABASE_URL
const MIGRATIONS = path.resolve(__dirname, '../../app/src/server/db/migrations')

const { create } = vi.hoisted(() => ({ create: vi.fn() }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create }
  },
}))
vi.mock('./services/ssm', () => ({ getSsmParameter: vi.fn().mockResolvedValue('key') }))
vi.mock('./services/sqs', () => ({ enqueueAutoBatchFollowup: vi.fn() }))

import { getSsmParameter } from './services/ssm'

const TENANT = 'aaaaaaaa-aaaa-4aaa-9aaa-aaaaaaaaaaaa'
const PAGE = 'cccccccc-cccc-4ccc-9ccc-cccccccccccc'
const CONV = 'bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb'
const MSG = '11111111-1111-4111-9111-111111111111'

describe.skipIf(!ADMIN_URL)('ai-worker (実 DB)', () => {
  const name = `worker_test_${Date.now()}`
  let admin: ReturnType<typeof postgres>
  let sql: ReturnType<typeof postgres>
  let handler: typeof import('./handler').handler

  const migrate = async (filter: (file: string) => boolean) => {
    for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      if (filter(file)) await sql.unsafe(readFileSync(path.join(MIGRATIONS, file), 'utf8'))
    }
  }

  const run = () =>
    handler(
      {
        Records: [
          {
            messageId: 'm',
            body: JSON.stringify({ jobType: 'draft', conversationId: CONV, triggerMessageId: MSG }),
            attributes: { ApproximateReceiveCount: '1' },
          },
        ],
      } as unknown as SQSEvent,
      {} as never,
      () => {},
    )

  const draft = async () => (await sql`select status, body from ai_drafts`)[0]

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1 })
    await admin.unsafe(`create database ${name}`)
    const url = new URL(ADMIN_URL!)
    url.pathname = `/${name}`
    sql = postgres(url.toString(), { max: 1 })
    vi.stubEnv('DATABASE_URL', url.toString())
    vi.stubEnv('DATABASE_URL_SERVICE_ROLE', url.toString())
    vi.stubEnv('ANTHROPIC_API_KEY_SSM_KEY', '/test')
    ;({ handler } = await import('./handler'))

    await migrate((f) => f < '0006')
    await sql`insert into tenants (id, slug, name, plan, status) values (${TENANT}, 't', 'T', 'free', 'active')`
    await sql`insert into connected_pages (id, tenant_id, page_id, page_name, page_access_token_encrypted, webhook_verify_token_ssm_key, price_guide)
              values (${PAGE}, ${TENANT}, 'p', 'P', '\\x00', 'k', 'PRICE-MARKER')`
    await sql`insert into conversations (id, tenant_id, page_id, customer_psid) values (${CONV}, ${TENANT}, ${PAGE}, 'psid')`
    await sql`insert into messages (id, tenant_id, conversation_id, direction, meta_message_id, body, message_type, timestamp)
              values (${MSG}, ${TENANT}, ${CONV}, 'inbound', 'mid', 'How much?', 'text', now())`
  })

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    create.mockReset().mockResolvedValue({
      content: [{ type: 'text', text: 'Draft.' }],
      model: 'test-model',
      usage: { input_tokens: 1, output_tokens: 1 },
    })
    await sql`delete from ai_drafts`
    await sql`insert into ai_drafts (tenant_id, conversation_id, message_id, status) values (${TENANT}, ${CONV}, ${MSG}, 'pending')`
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    await sql?.end()
    await admin?.unsafe(`drop database if exists ${name} with (force)`)
    await admin?.end()
  })

  it('0006 適用前でも下書きを生成し、相場も使う', async () => {
    expect(1).toBe(2) // ci-probe: #167 の確認用。すぐ戻す
    await run()
    expect(await draft()).toEqual({ status: 'ready', body: 'Draft.' })
    expect(JSON.stringify(create.mock.calls[0][0].system)).toContain('PRICE-MARKER')
  })

  it('0006 適用後は計測行も書く', async () => {
    await migrate((f) => f >= '0006')
    await run()
    expect(await draft()).toEqual({ status: 'ready', body: 'Draft.' })
    const rows = await sql`select d.status from draft_metrics m join ai_drafts d on d.id = m.draft_id`
    expect(rows).toHaveLength(1)
  })

  it('計測の書き込みが失敗しても下書きは残る', async () => {
    await sql`alter table draft_metrics add constraint test_reject check (false) not valid`
    await run()
    expect(await draft()).toEqual({ status: 'ready', body: 'Draft.' })
    await sql`alter table draft_metrics drop constraint test_reject`
  })

  it('生成中に破棄された下書きには計測行を書かない', async () => {
    await sql`delete from draft_metrics`
    create.mockImplementation(async () => {
      await sql`update ai_drafts set status = 'dismissed'`
      return {
        content: [{ type: 'text', text: 'Draft.' }],
        model: 'test-model',
        usage: { input_tokens: 1, output_tokens: 1 },
      }
    })
    await run()
    expect(await sql`select id from draft_metrics`).toHaveLength(0)
  })
  // #85
  it('再生成の失敗: 本文があれば ready のまま残し、なければ failed にする', async () => {
    const regenerate = (receiveCount = 1) =>
      handler(
        {
          Records: [
            {
              messageId: 'm',
              body: JSON.stringify({ jobType: 'draft', conversationId: CONV, triggerType: 'regenerate' }),
              attributes: { ApproximateReceiveCount: String(receiveCount) },
            },
          ],
        } as unknown as SQSEvent,
        {} as never,
        () => {},
      )
    create.mockRejectedValue(Object.assign(new Error('bad'), { status: 400 }))

    await regenerate()
    expect(await draft()).toEqual({ status: 'failed', body: null })

    // 外側の catch (最後の配信での想定外のエラー) でも同じ
    vi.mocked(getSsmParameter).mockRejectedValueOnce(new Error('ssm'))
    await sql`update ai_drafts set status = 'pending'`
    await regenerate(3)
    expect(await draft()).toEqual({ status: 'failed', body: null })

    await sql`update ai_drafts set status = 'pending', body = 'previous'`
    await regenerate()
    expect(await draft()).toEqual({ status: 'ready', body: 'previous' })
  })

  // #85: 遅れた自動生成ジョブと、再試行 (再生成) の順序
  describe('自動生成の失敗と再試行が重なったとき', () => {
    const job = (extra: object, receiveCount = 1, sentAt?: number) =>
      handler(
        {
          Records: [
            {
              messageId: 'm',
              body: JSON.stringify({ jobType: 'draft', conversationId: CONV, ...extra }),
              attributes: {
                ApproximateReceiveCount: String(receiveCount),
                ...(sentAt && { SentTimestamp: String(sentAt) }),
              },
            },
          ],
        } as unknown as SQSEvent,
        {} as never,
        () => {},
      )
    const rejected = Object.assign(new Error('bad request'), { status: 400 })
    const id = async () => (await sql`select id from ai_drafts`)[0].id as string

    it('再試行が先に成功していれば、あとからの失敗は書かない', async () => {
      create.mockImplementation(async () => {
        await sql`update ai_drafts set status = 'ready', body = 'Retry.'`
        throw rejected
      })
      const info = vi.spyOn(console, 'info')
      await job({})
      expect(await draft()).toEqual({ status: 'ready', body: 'Retry.' })
      // 書いていないので、保存のログは出さない
      const events = info.mock.calls.map(([entry]) => (entry as { event?: string }).event)
      expect(events).toContain('draft_persist_skipped')
      expect(events).not.toContain('draft_persisted')
      info.mockRestore()
    })

    it('最後の受信で想定外の失敗になっても、成功した下書きは残す', async () => {
      await sql`update ai_drafts set status = 'ready', body = 'Retry.'`
      vi.mocked(getSsmParameter).mockRejectedValueOnce(new Error('ssm down'))
      await job({}, 3)
      expect(await draft()).toEqual({ status: 'ready', body: 'Retry.' })
    })

    it('先に failed になっていても、頼まれた再生成の本文は保存する', async () => {
      await sql`update ai_drafts set status = 'failed'`
      await job({ triggerType: 'regenerate', draftId: await id() })
      expect(await draft()).toEqual({ status: 'ready', body: 'Draft.' })
    })

    it('破棄した下書きは、再生成の本文で戻さない', async () => {
      await sql`update ai_drafts set status = 'dismissed'`
      await job({ triggerType: 'regenerate', draftId: await id() })
      expect((await draft()).status).toBe('dismissed')
    })
  })

  // #85: 遅れた自動生成が、あとから成功したとき
  describe('遅れた自動生成が成功したとき', () => {
    const job = (extra: object, sentAt: number) =>
      handler(
        {
          Records: [
            {
              messageId: 'm',
              body: JSON.stringify({ jobType: 'draft', conversationId: CONV, ...extra }),
              attributes: { ApproximateReceiveCount: '1', SentTimestamp: String(sentAt) },
            },
          ],
        } as unknown as SQSEvent,
        {} as never,
        () => {},
      )
    const reply = (text: string) => ({
      content: [{ type: 'text', text }],
      model: 'test-model',
      usage: { input_tokens: 1, output_tokens: 1 },
    })

    it('投入のあとに生成した本文は上書きしない', async () => {
      const oldJobSentAt = Date.now() - 60_000
      create.mockResolvedValueOnce(reply('Regenerated.'))
      await job({ triggerType: 'regenerate', instruction: 'shorter' }, Date.now())

      const info = vi.spyOn(console, 'info')
      await job({}, oldJobSentAt)
      expect(await draft()).toEqual({ status: 'ready', body: 'Regenerated.' })
      const events = info.mock.calls.map(([entry]) => (entry as { event?: string }).event)
      expect(events).toContain('draft_persist_skipped')
      info.mockRestore()
    })

    it('投入の前に生成を始めた本文は、終わりがあとでも上書きする', async () => {
      await sql`update ai_drafts set status = 'ready', body = 'Older.', latency_ms = 10000, updated_at = now()`
      await job({}, Date.now() - 5000)
      expect(await draft()).toEqual({ status: 'ready', body: 'Draft.' })
    })

    it('会話を読んだ後に投入されたジョブの本文は書く', async () => {
      const sleep = () => new Promise((resolve) => setTimeout(resolve, 20))
      let newerJobSentAt = 0
      // 会話を読んだ後、Anthropic を呼ぶ前に、次のジョブが投入される
      vi.mocked(getSsmParameter).mockImplementationOnce(async () => {
        await sleep()
        newerJobSentAt = Date.now()
        await sleep()
        return 'key'
      })
      await job({}, Date.now() - 60_000)

      create.mockResolvedValueOnce(reply('Newer.'))
      await job({}, newerJobSentAt)
      expect(await draft()).toEqual({ status: 'ready', body: 'Newer.' })
    })

    // 再生成を頼まれた直後の行 (regenerate-draft.fn.ts と同じ状態)
    const requestRegenerate = () =>
      sql`update ai_drafts set status = 'pending', body = 'Edited.', error = null,
          latency_ms = 10, updated_at = now()`

    it('再生成の生成中は、古いジョブは書かず、再生成が失敗したら前の本文が残る', async () => {
      await requestRegenerate()
      await job({}, Date.now() - 60_000)
      expect(await draft()).toEqual({ status: 'pending', body: 'Edited.' })

      create.mockRejectedValueOnce(Object.assign(new Error('bad'), { status: 400 }))
      await job({ triggerType: 'regenerate' }, Date.now())
      expect(await draft()).toEqual({ status: 'ready', body: 'Edited.' })

      // 再生成が失敗して戻った本文は、その前に投入された自動生成の再配信でも消えない
      await job({}, Date.now() - 60_000)
      expect(await draft()).toEqual({ status: 'ready', body: 'Edited.' })
    })

    it('再生成の生成中は、古いジョブの最後の失敗でも行を failed にしない', async () => {
      await requestRegenerate()
      vi.mocked(getSsmParameter).mockRejectedValueOnce(new Error('ssm down'))
      await handler(
        {
          Records: [
            {
              messageId: 'm',
              body: JSON.stringify({ jobType: 'draft', conversationId: CONV }),
              attributes: {
                ApproximateReceiveCount: '3',
                SentTimestamp: String(Date.now() - 60_000),
              },
            },
          ],
        } as unknown as SQSEvent,
        {} as never,
        () => {},
      )
      expect(await draft()).toEqual({ status: 'pending', body: 'Edited.' })
    })

    it('生成を待つ間に次の受信が届いても、待っているジョブは書く', async () => {
      // webhook は message_id だけを差し替え、updated_at は進めない
      await sql`update ai_drafts set body = 'Previous.', updated_at = ${new Date(Date.now() - 60_000)}`
      await job({}, Date.now() - 59_000)
      expect(await draft()).toEqual({ status: 'ready', body: 'Draft.' })
    })

    it('時計のずれで更新時刻が投入の少し後でも書く', async () => {
      await sql`update ai_drafts set updated_at = now()`
      await job({}, Date.now() - 2000)
      expect(await draft()).toEqual({ status: 'ready', body: 'Draft.' })
    })

    it('生成を待っている行には書く', async () => {
      // 行を pending にしてから投入する
      await sql`update ai_drafts set updated_at = ${new Date(Date.now() - 61_000)}`
      await job({}, Date.now() - 60_000)
      expect(await draft()).toEqual({ status: 'ready', body: 'Draft.' })
    })

    it('失敗が残る行でも、その生成より後に投入されたジョブは書く', async () => {
      await sql`update ai_drafts set status = 'ready', body = 'Previous.', error = 'server_error', latency_ms = 10, updated_at = ${new Date(Date.now() - 61_000)}`
      await job({}, Date.now() - 60_000)
      expect(await draft()).toEqual({ status: 'ready', body: 'Draft.' })
    })

    it('開始時刻の記録がない失敗の行も、古いジョブは上書きしない', async () => {
      await sql`update ai_drafts set status = 'ready', body = 'Previous.', error = 'internal_error', latency_ms = null, updated_at = now()`
      await job({}, Date.now() - 60_000)
      expect(await draft()).toEqual({ status: 'ready', body: 'Previous.' })
    })
  })

  // 外部 (Messenger アプリなど) から返信済みの場合。返信の行が後のテストに影響するので後ろに置く
  it('返信対象がなく破棄するときは、failed の下書きも含めてハッシュを消す', async () => {
    await sql`delete from draft_metrics`
    await sql`insert into messages (tenant_id, conversation_id, direction, body, message_type, timestamp)
              values (${TENANT}, ${CONV}, 'outbound', 'replied elsewhere', 'text', now())`
    const [failed] = await sql`insert into ai_drafts (tenant_id, conversation_id, status)
                               values (${TENANT}, ${CONV}, 'failed') returning id`
    const [pending] = await sql`select id from ai_drafts where status = 'pending'`
    for (const [draftId, outcome] of [[failed.id, null], [pending.id, 'superseded']]) {
      await sql`insert into draft_metrics (tenant_id, conversation_id, draft_id, trigger_type, prompt_version, masking_version, fp_norm, outcome)
                values (${TENANT}, ${CONV}, ${draftId}, 'auto', 'p', 'm1', 'n', ${outcome})`
    }

    await run()

    expect(create).not.toHaveBeenCalled()
    expect(await sql`select id from ai_drafts where status <> 'dismissed'`).toHaveLength(0)
    expect(await sql`select id from draft_metrics where fp_norm is not null`).toHaveLength(0)
  })

  // #85: 外部から返信した後の、古い自動生成ジョブ
  describe('返信対象がないときの破棄', () => {
    const run = (sentAt: number) =>
      handler(
        {
          Records: [
            {
              messageId: 'm',
              body: JSON.stringify({ jobType: 'draft', conversationId: CONV }),
              attributes: { ApproximateReceiveCount: '1', SentTimestamp: String(sentAt) },
            },
          ],
        } as unknown as SQSEvent,
        {} as never,
        () => {},
      )
    const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000)
    const replyAt = (secondsAgo: number) =>
      sql`insert into messages (tenant_id, conversation_id, direction, body, message_type, timestamp)
          values (${TENANT}, ${CONV}, 'outbound', 'replied elsewhere', 'text', ${at(secondsAgo)})`
    // 返信の行は前のテストの分を消してから入れる
    beforeEach(async () => {
      await sql`delete from messages where direction = 'outbound'`
      await sql`update messages set timestamp = ${at(120)}`
    })

    it('返信より後に作り直した下書きは、古いジョブが破棄しない', async () => {
      await replyAt(40)
      await sql`update ai_drafts set status = 'ready', body = 'Regenerated.', updated_at = ${at(10)}`
      await run(Date.now() - 60_000)
      expect(await draft()).toEqual({ status: 'ready', body: 'Regenerated.' })
    })

    it('返信より後に再生成を頼んだ行は破棄せず、再生成の本文が書き込まれる', async () => {
      await replyAt(40)
      await sql`update ai_drafts set status = 'pending', body = 'Edited.', updated_at = ${at(10)}`
      await run(Date.now() - 60_000)
      expect(await draft()).toEqual({ status: 'pending', body: 'Edited.' })

      await handler(
        {
          Records: [
            {
              messageId: 'r',
              body: JSON.stringify({ jobType: 'draft', conversationId: CONV, triggerType: 'regenerate' }),
              attributes: { ApproximateReceiveCount: '1', SentTimestamp: String(Date.now()) },
            },
          ],
        } as unknown as SQSEvent,
        {} as never,
        () => {},
      )
      expect(await draft()).toEqual({ status: 'ready', body: 'Draft.' })
    })

    it('返信より前の下書きは破棄する', async () => {
      await replyAt(10)
      await sql`update ai_drafts set status = 'ready', body = 'Stale.', updated_at = ${at(30)}`
      await run(Date.now() - 60_000)
      expect((await draft()).status).toBe('dismissed')
    })

    it('返信より前に始めた生成の本文は、返信のあとに書き終えていても破棄する', async () => {
      await replyAt(40)
      await sql`update ai_drafts set status = 'ready', body = 'Stale.', latency_ms = 60000, updated_at = ${at(10)}`
      await run(Date.now() - 90_000)
      expect((await draft()).status).toBe('dismissed')
    })

    it('返信の直後に更新された行でも、ジョブの投入前なら破棄する', async () => {
      await replyAt(40)
      await sql`update ai_drafts set updated_at = ${at(30)}`
      await run(Date.now() - 20_000)
      expect((await draft()).status).toBe('dismissed')
    })
  })
})
