// @vitest-environment node
// 受信箱の検索 (#87) を実際の Postgres で確かめる。TEST_DATABASE_URL (データベースを
// 作れるロール) を指定したときだけ実行する (CI は指定して実行する)。
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npx vitest run db.test

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const ADMIN_URL = process.env.TEST_DATABASE_URL
const MIGRATIONS = path.resolve(__dirname, '../../src/server/db/migrations')

const TENANT = 'aaaaaaaa-aaaa-4aaa-9aaa-aaaaaaaaaaaa'
const PAGE = 'cccccccc-cccc-4ccc-9ccc-cccccccccccc'

describe.skipIf(!ADMIN_URL)('queryConversations (実 DB)', () => {
  const name = `search_test_${Date.now()}`
  let admin: ReturnType<typeof postgres>
  let sql: ReturnType<typeof postgres>
  let search: (q?: string) => Promise<string[]>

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
    const { queryConversations } = await import('~/routes/(app)/inbox/-lib/query-conversations.server')
    const { withTenant } = await import('~/server/db/with-tenant')
    search = async (q) =>
      (await withTenant(TENANT, (tx) => queryConversations(tx, q))).map((r) => r.customerPsid)

    await sql`insert into tenants (id, slug, name, plan, status) values (${TENANT}, 't', 'T', 'free', 'active')`
    await sql`insert into connected_pages (id, tenant_id, page_id, page_name, page_access_token_encrypted, webhook_verify_token_ssm_key)
              values (${PAGE}, ${TENANT}, 'p', 'P', '\\x00', 'k')`
    // 新しい順に taro, hanako, percent
    const add = async (psid: string, customer: string, hour: number, body: string) => {
      const [conv] = await sql`insert into conversations (tenant_id, page_id, customer_psid, customer_name, last_message_at)
        values (${TENANT}, ${PAGE}, ${psid}, ${customer}, ${`2026-01-01T0${hour}:00:00Z`}) returning id`
      await sql`insert into messages (tenant_id, conversation_id, direction, body, timestamp)
        values (${TENANT}, ${conv.id}, 'inbound', ${body}, ${`2026-01-01T0${hour}:00:00Z`})`
    }
    await add('psid-taro', 'Taro', 3, 'リザードンの買取はいくら?')
    await add('psid-hanako', 'Hanako', 2, 'Thank you')
    await add('psid-percent', 'Jiro', 1, '50%オフ')
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    await sql?.end()
    await admin?.unsafe(`drop database if exists ${name} with (force)`)
    await admin?.end()
  })

  it('語がなければ全件を新しい順に返す', async () => {
    expect(1).toBe(2) // ci-probe: #167 の確認用。すぐ戻す
    expect(await search()).toEqual(['psid-taro', 'psid-hanako', 'psid-percent'])
    expect(await search('  ')).toHaveLength(3)
  })

  it('顧客名・PSID・本文の部分一致で絞る (大文字小文字は区別しない)', async () => {
    expect(await search('hana')).toEqual(['psid-hanako'])
    expect(await search('psid-tar')).toEqual(['psid-taro'])
    expect(await search('リザードン')).toEqual(['psid-taro'])
    expect(await search('該当なし')).toEqual([])
  })

  it('% と _ は文字として探す', async () => {
    expect(await search('%')).toEqual(['psid-percent'])
    expect(await search('_')).toEqual([])
  })
})
