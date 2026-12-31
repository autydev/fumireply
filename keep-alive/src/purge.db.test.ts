// 90 日の境界を実際の Postgres で確かめる (#129)。TEST_DATABASE_URL (データベースを作れる
// ロール) を指定したときだけ実行する。
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { purgeDraftMetrics } from './handler'

const ADMIN_URL = process.env.TEST_DATABASE_URL
const MIGRATIONS = path.resolve(__dirname, '../../app/src/server/db/migrations')

describe.skipIf(!ADMIN_URL)('purgeDraftMetrics (実 DB)', () => {
  const name = `purge_test_${Date.now()}`
  let admin: ReturnType<typeof postgres>
  let sql: ReturnType<typeof postgres>
  let url: string

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1 })
    await admin.unsafe(`create database ${name}`)
    const target = new URL(ADMIN_URL!)
    target.pathname = `/${name}`
    url = target.toString()
    sql = postgres(url, { max: 1 })
  })

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`drop database if exists ${name} with (force)`)
    await admin?.end()
  })

  it('テーブルがないときは 42P01、あるときは 90 日を過ぎた行だけを消す', async () => {
    expect(1).toBe(2) // ci-probe: #167 の確認用。すぐ戻す
    await expect(purgeDraftMetrics(url)).rejects.toMatchObject({ code: '42P01' })

    for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      await sql.unsafe(readFileSync(path.join(MIGRATIONS, file), 'utf8'))
    }
    const tenant = 'aaaaaaaa-aaaa-4aaa-9aaa-aaaaaaaaaaaa'
    await sql`insert into tenants (id, slug, name, plan, status) values (${tenant}, 't', 'T', 'free', 'active')`
    const [page] = await sql`insert into connected_pages (tenant_id, page_id, page_name, page_access_token_encrypted, webhook_verify_token_ssm_key)
      values (${tenant}, 'p', 'P', '\\x00', 'k') returning id`
    const [conv] = await sql`insert into conversations (tenant_id, page_id, customer_psid)
      values (${tenant}, ${page.id}, 'psid') returning id`
    await sql`insert into draft_metrics (tenant_id, conversation_id, trigger_type, prompt_version, masking_version, draft_masked, created_at)
      select ${tenant}, ${conv.id}, 'auto', 'p', 'm1', 'text', now() - d * interval '1 day'
        from unnest(array[1, 89, 91, 200]) d`

    expect(await purgeDraftMetrics(url)).toBe(2)
    expect(await purgeDraftMetrics(url)).toBe(0)
    const [left] = await sql`select count(*)::int as n from draft_metrics where draft_masked is not null`
    expect(left.n).toBe(2)
  })
})
