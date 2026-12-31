// @vitest-environment node
// migration が作る一般ロール fumireply_app の権限を、実際の Postgres で確かめる (#181)。
// TEST_DATABASE_URL (データベースとロールを作れて、SET ROLE できるロール) を指定したときだけ
// 実行する (CI は指定して実行する)。
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npx vitest run db.test

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ADMIN_URL = process.env.TEST_DATABASE_URL
const MIGRATIONS = path.resolve(__dirname, '../../src/server/db/migrations')
const ROLE = 'fumireply_app'
const ADMIN_ONLY = ['deletion_log', 'tenants']
const GRANTED = ['ai_drafts', 'connected_pages', 'conversations', 'draft_metrics', 'messages'] as const
type Table = (typeof GRANTED)[number]

const UPDATE_COLUMN: Record<Table, string> = {
  connected_pages: 'page_name',
  conversations: 'customer_name',
  messages: 'body',
  ai_drafts: 'body',
  draft_metrics: 'model',
}

type Tenant = { id: string; page: string; conversation: string }
const A: Tenant = {
  id: 'aaaaaaaa-aaaa-4aaa-9aaa-000000000000',
  page: 'aaaaaaaa-aaaa-4aaa-9aaa-000000000001',
  conversation: 'aaaaaaaa-aaaa-4aaa-9aaa-000000000002',
}
const B: Tenant = {
  id: 'bbbbbbbb-bbbb-4bbb-9bbb-000000000000',
  page: 'bbbbbbbb-bbbb-4bbb-9bbb-000000000001',
  conversation: 'bbbbbbbb-bbbb-4bbb-9bbb-000000000002',
}

/** `t` の行として挿入できる 1 行。`suffix` は一意制約を避けるための値。 */
function rowFor(table: Table, t: Tenant, suffix: string): Record<string, string> {
  const base = { tenant_id: t.id }
  switch (table) {
    case 'connected_pages':
      return {
        ...base,
        page_id: `page-${suffix}`,
        page_name: 'P',
        page_access_token_encrypted: '\\x00',
        webhook_verify_token_ssm_key: 'k',
      }
    case 'conversations':
      return { ...base, page_id: t.page, customer_psid: `psid-${suffix}` }
    case 'messages':
      return {
        ...base,
        conversation_id: t.conversation,
        direction: 'inbound',
        body: 'hi',
        timestamp: '2027-01-01T00:00:00Z',
      }
    case 'ai_drafts':
      return { ...base, conversation_id: t.conversation, status: 'sent' }
    case 'draft_metrics':
      return {
        ...base,
        conversation_id: t.conversation,
        trigger_type: 'auto',
        prompt_version: 'v1',
        masking_version: 'v1',
      }
  }
}

describe.skipIf(!ADMIN_URL)('一般ロール fumireply_app (実 DB)', () => {
  const name = `app_role_test_${Date.now()}`
  let admin: ReturnType<typeof postgres>
  let sql: ReturnType<typeof postgres>

  /** fumireply_app に切り替えたトランザクションで実行する。 */
  const asApp = <T>(tenantId: string, fn: (tx: postgres.TransactionSql) => Promise<T>) =>
    sql.begin(async (tx) => {
      await tx.unsafe(`set local role ${ROLE}`)
      await tx`select set_config('app.tenant_id', ${tenantId}, true)`
      return fn(tx)
    })

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1 })
    await admin.unsafe(`create database ${name}`)
    const url = new URL(ADMIN_URL!)
    url.pathname = `/${name}`
    sql = postgres(url.toString(), { max: 1 })
    for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      await sql.unsafe(readFileSync(path.join(MIGRATIONS, file), 'utf8'))
    }

    for (const [key, t] of Object.entries({ a: A, b: B })) {
      await sql`insert into tenants (id, slug, name) values (${t.id}, ${key}, ${key})`
      // 外部キーで参照される表から順に入れる。
      for (const table of ['connected_pages', 'conversations', 'messages', 'ai_drafts', 'draft_metrics'] as const) {
        const id = table === 'connected_pages' ? t.page : table === 'conversations' ? t.conversation : null
        const row = { ...rowFor(table, t, key), ...(id && { id }) }
        await sql`insert into ${sql(table)} ${sql(row)}`
      }
    }
  }, 60_000)

  afterAll(async () => {
    await sql?.end()
    await admin?.unsafe(`drop database if exists ${name} with (force)`)
    await admin?.end()
  })

  it('RLS を越えられず、ログインできず、public の表を所有しない', async () => {
    const [role] = await sql`
      select rolsuper, rolbypassrls, rolcanlogin,
        (select count(*)::int from pg_tables where schemaname = 'public' and tableowner = rolname) as owned
      from pg_roles where rolname = ${ROLE}`
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false, rolcanlogin: false, owned: 0 })
  })

  // 表を追加して RLS か許可を忘れると、ここで失敗する。
  it('管理者専用の表を除くすべての表に RLS があり、読み書きの 4 権限だけを持つ', async () => {
    const rows = await sql`
      select c.relname as table, c.relrowsecurity as rls,
        array(
          select p from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
          where has_table_privilege(${ROLE}, c.oid, p)
        ) as privileges
      from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
      order by c.relname`

    const app = rows.filter((r) => !ADMIN_ONLY.includes(r.table))
    expect(app.map((r) => r.table)).toEqual([...GRANTED])
    for (const r of app) {
      expect(r, r.table).toMatchObject({ rls: true, privileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] })
    }
    for (const r of rows.filter((r) => ADMIN_ONLY.includes(r.table))) {
      expect(r.privileges, r.table).toEqual([])
    }
  })

  it.each(GRANTED)('%s: 自テナントの行だけを読み書きできる', async (table) => {
    const column = UPDATE_COLUMN[table]

    const selected = await asApp(A.id, (tx) => tx`select tenant_id from ${tx(table)}`)
    expect(selected.map((r) => r.tenant_id)).toEqual([A.id])

    const [inserted] = await asApp(A.id, (tx) =>
      tx`insert into ${tx(table)} ${tx(rowFor(table, A, 'own'))} returning id`,
    )
    const updated = await asApp(A.id, (tx) =>
      tx`update ${tx(table)} set ${tx(column)} = 'x' where id = ${inserted!.id}`,
    )
    expect(updated.count).toBe(1)
    const deleted = await asApp(A.id, (tx) => tx`delete from ${tx(table)} where id = ${inserted!.id}`)
    expect(deleted.count).toBe(1)

    await expect(
      asApp(A.id, (tx) => tx`insert into ${tx(table)} ${tx(rowFor(table, B, 'cross'))}`),
    ).rejects.toMatchObject({ code: '42501' })
    const others = await asApp(A.id, (tx) =>
      tx`update ${tx(table)} set ${tx(column)} = 'x' where tenant_id = ${B.id}`,
    )
    expect(others.count).toBe(0)
    const removed = await asApp(A.id, (tx) => tx`delete from ${tx(table)} where tenant_id = ${B.id}`)
    expect(removed.count).toBe(0)
  })

  it.each(ADMIN_ONLY)('%s: 読み書きが 42501 で拒否される', async (table) => {
    for (const query of [
      `select * from ${table}`,
      `insert into ${table} default values`,
      `update ${table} set id = id`,
      `delete from ${table}`,
    ]) {
      await expect(asApp(A.id, (tx) => tx.unsafe(query)), query).rejects.toMatchObject({
        code: '42501',
      })
    }
  })

  // 別の DB の migration が同じロールを作っている最中の状況を、仮の名前で再現する。
  it('ロールを同時に作っても失敗しない', async () => {
    const role = `${name}_race`
    const [createRole] = readFileSync(path.join(MIGRATIONS, '0007_app_role.sql'), 'utf8')
      .split('--> statement-breakpoint')
    const statement = createRole!.replaceAll(ROLE, role)
    const first = postgres(ADMIN_URL!, { max: 1 })
    const second = postgres(ADMIN_URL!, { max: 1 })
    try {
      const [backend] = await second`select pg_backend_pid() as pid`
      let racing: Promise<unknown> | undefined
      await first.begin(async (tx) => {
        await tx.unsafe(statement)
        racing = second.unsafe(statement).then(() => 'ok', (e: unknown) => e)
        // 2 本目が 1 本目のコミット待ちになってから、コミットする。
        await expect
          .poll(async () => {
            const [row] = await admin`
              select wait_event_type from pg_stat_activity where pid = ${backend!.pid}`
            return row?.wait_event_type
          })
          .toBe('Lock')
      })
      expect(await racing).toBe('ok')
    } finally {
      await Promise.all([first.end(), second.end()])
      await admin.unsafe(`drop role if exists ${role}`)
    }
  })
})
