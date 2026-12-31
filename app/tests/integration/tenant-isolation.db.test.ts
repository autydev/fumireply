// @vitest-environment node
// RLS によるテナント分離を、一般ロールで接続した実際の Postgres で確かめる (#161 H3)。
// TEST_DATABASE_URL を指定したときだけ実行する。CI では実行されない。
// 指定するロールには、データベースを作る権限に加えて、ロールを作る権限も必要。
// 本番や共有の DB には接続しないこと。
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npx vitest run db.test

import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { sql, type SQL } from 'drizzle-orm'
import postgres from 'postgres'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const ADMIN_URL = process.env.TEST_DATABASE_URL
const MIGRATIONS = path.resolve(__dirname, '../../src/server/db/migrations')

const TABLES = [
  'connected_pages',
  'conversations',
  'messages',
  'ai_drafts',
  'deletion_log',
  'draft_metrics',
] as const
type Table = (typeof TABLES)[number]

// 更新を試すときに書き換える列
const UPDATE_COLUMN: Record<Table, string> = {
  connected_pages: 'page_name',
  conversations: 'customer_name',
  messages: 'body',
  ai_drafts: 'body',
  deletion_log: 'psid_hash',
  draft_metrics: 'model',
}

type Tenant = { id: string; rows: Record<Table, string> }

function tenant(n: 'a' | 'b'): Tenant {
  const id = (i: number) => `${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-9${n.repeat(3)}-${String(i).padStart(12, '0')}`
  return {
    id: id(0),
    rows: {
      connected_pages: id(1),
      conversations: id(2),
      messages: id(3),
      ai_drafts: id(4),
      deletion_log: id(5),
      draft_metrics: id(6),
    },
  }
}

const A = tenant('a')
const B = tenant('b')

/** `t` の行として挿入できる 1 行。`suffix` は一意制約を避けるための値。 */
function rowFor(table: Table, t: Tenant, id: string, suffix: string) {
  const base = { id, tenant_id: t.id }
  const conversation_id = t.rows.conversations
  switch (table) {
    case 'connected_pages':
      return {
        ...base,
        page_id: `page-${suffix}`,
        page_name: 'Page',
        page_access_token_encrypted: Buffer.from([0]),
        webhook_verify_token_ssm_key: 'k',
      }
    case 'conversations':
      return { ...base, page_id: t.rows.connected_pages, customer_psid: `psid-${suffix}` }
    case 'messages':
      return {
        ...base,
        conversation_id,
        direction: 'inbound',
        body: 'hello',
        timestamp: '2026-01-01T00:00:00Z',
      }
    case 'ai_drafts':
      // pending / ready は会話ごとに 1 件までなので dismissed にする
      return { ...base, conversation_id, status: 'dismissed', body: 'draft' }
    case 'deletion_log':
      return { ...base, psid_hash: 'hash', confirmation_code: `code-${suffix}` }
    case 'draft_metrics':
      return {
        ...base,
        conversation_id,
        trigger_type: 'auto',
        prompt_version: 'p',
        masking_version: 'm1',
        model: 'model',
      }
  }
}

/** drizzle は DB のエラーを包むので、SQLSTATE は cause にある。 */
function sqlState(err: unknown) {
  return (err as { cause?: { code?: string } }).cause?.code
}

async function rejectedState(promise: Promise<unknown>) {
  return promise.then(
    () => 'resolved',
    (err: unknown) => sqlState(err),
  )
}

describe.skipIf(!ADMIN_URL)('テナント分離 (実 DB・一般ロール)', () => {
  const suffix = `${Date.now()}_${randomBytes(4).toString('hex')}`
  const dbName = `isolation_test_${suffix}`
  const roleName = `isolation_role_${suffix}`
  const password = randomBytes(24).toString('hex')
  let admin: ReturnType<typeof postgres>
  let owner: ReturnType<typeof postgres>
  let appUrl: string
  let db: typeof import('~/server/db/client').db
  let withTenant: typeof import('~/server/db/with-tenant').withTenant

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1 })
    await admin.unsafe(`create database ${dbName}`)
    const ownerUrl = new URL(ADMIN_URL!)
    ownerUrl.pathname = `/${dbName}`
    owner = postgres(ownerUrl.toString(), { max: 1, onnotice: () => {} })
    for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      await owner.unsafe(readFileSync(path.join(MIGRATIONS, file), 'utf8'))
    }

    await admin.unsafe(
      `create role ${roleName} login nosuperuser nobypassrls password '${password}'`,
    )
    await owner.unsafe(`grant usage on schema public to ${roleName}`)
    await owner.unsafe(
      `grant select, insert, update, delete on all tables in schema public to ${roleName}`,
    )
    const url = new URL(ownerUrl)
    url.username = roleName
    url.password = password
    appUrl = url.toString()

    for (const [key, value] of Object.entries({
      DATABASE_URL: appUrl,
      DATABASE_URL_SERVICE_ROLE: ownerUrl.toString(),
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
    ;({ db } = await import('~/server/db/client'))
    ;({ withTenant } = await import('~/server/db/with-tenant'))
  })

  beforeEach(async () => {
    await owner`truncate tenants cascade`
    for (const [t, slug] of [
      [A, 'a'],
      [B, 'b'],
    ] as const) {
      await owner`insert into tenants (id, slug, name) values (${t.id}, ${slug}, ${slug})`
      for (const table of TABLES) {
        await owner`insert into ${owner(table)} ${owner(rowFor(table, t, t.rows[table], slug))}`
      }
    }
  })

  // ロールは DB をまたいで共有されるので、接続、DB、ロールの順に片付ける
  afterAll(async () => {
    await db?.$client.end()
    await owner?.end()
    vi.unstubAllEnvs()
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`)
    await admin?.unsafe(`drop role if exists ${roleName}`)
    await admin?.end()
  })

  const query = (tenantId: string, statement: SQL) =>
    withTenant(tenantId, async (tx) => [...(await tx.execute(statement))])

  const selectAll = (table: Table) => sql`select id, tenant_id from ${sql.identifier(table)}`

  const insert = (table: Table, row: Record<string, unknown>) =>
    sql`insert into ${sql.identifier(table)}
        (${sql.join(Object.keys(row).map((k) => sql.identifier(k)), sql`, `)})
        values (${sql.join(Object.values(row).map((v) => sql`${v}`), sql`, `)})`

  const ownerRow = async (table: Table, id: string) =>
    [...(await owner`select * from ${owner(table)} where id = ${id}`)]

  const countOf = async (table: Table, tenantId: string) =>
    (await owner`select count(*)::int as n from ${owner(table)} where tenant_id = ${tenantId}`)[0].n

  const only = (t: Tenant, table: Table) => [{ id: t.rows[table], tenant_id: t.id }]

  it('前提: RLS が効くロールで接続している', async () => {
    const roles = await db.execute(
      sql`select rolname, rolsuper, rolbypassrls from pg_roles where rolname = current_user`,
    )
    expect([...roles]).toEqual([
      expect.objectContaining({ rolsuper: false, rolbypassrls: false }),
    ])

    const owned = [
      ...(await db.execute(
        sql`select tablename, tableowner, tableowner = current_user as is_owner
            from pg_tables where schemaname = 'public'`,
      )),
    ].filter((r) => (TABLES as readonly string[]).includes(r.tablename as string))
    expect(owned).toHaveLength(TABLES.length)
    expect(owned.filter((r) => r.is_owner)).toEqual([])
  })

  it('tenant_id を持つ表はすべて RLS が有効', async () => {
    const rows = await owner`
      select c.table_name, k.relrowsecurity,
             exists (select 1 from pg_policies p
                     where p.schemaname = 'public' and p.tablename = c.table_name
                       and p.policyname = 'tenant_isolation') as has_policy
      from information_schema.columns c
      join pg_class k on k.oid = format('public.%I', c.table_name)::regclass
      where c.table_schema = 'public' and c.column_name = 'tenant_id'`

    expect(rows.map((r) => r.table_name).sort()).toEqual([...TABLES].sort())
    expect(rows.filter((r) => !r.relrowsecurity || !r.has_policy)).toEqual([])
  })

  it.each(TABLES)('A からは A の行だけが読める: %s', async (table) => {
    expect(await query(A.id, selectAll(table))).toEqual(only(A, table))
  })

  it.each(TABLES)('A から B の行を ID で指定しても読めない: %s', async (table) => {
    const rows = await query(A.id, sql`${selectAll(table)} where id = ${B.rows[table]}`)
    expect(rows).toEqual([])
  })

  it.each(TABLES)('A から B の行を更新できない: %s', async (table) => {
    const before = await ownerRow(table, B.rows[table])

    const rows = await query(
      A.id,
      sql`update ${sql.identifier(table)} set ${sql.identifier(UPDATE_COLUMN[table])} = 'changed'
          where id = ${B.rows[table]} returning id`,
    )

    expect(rows).toEqual([])
    expect(before).toHaveLength(1)
    expect(await ownerRow(table, B.rows[table])).toEqual(before)
  })

  it.each(TABLES)('A から B の行を削除できない: %s', async (table) => {
    const rows = await query(
      A.id,
      sql`delete from ${sql.identifier(table)} where id = ${B.rows[table]} returning id`,
    )

    expect(rows).toEqual([])
    expect(await ownerRow(table, B.rows[table])).toHaveLength(1)
  })

  it.each(TABLES)('A から B の行として挿入できない: %s', async (table) => {
    const before = await countOf(table, B.id)
    const row = rowFor(table, B, 'eeeeeeee-eeee-4eee-9eee-eeeeeeeeeeee', 'new')

    expect(await rejectedState(query(A.id, insert(table, row)))).toBe('42501')
    expect(await countOf(table, B.id)).toBe(before)
  })

  it('A の行を B に移せない', async () => {
    const id = A.rows.conversations

    const moved = query(A.id, sql`update conversations set tenant_id = ${B.id} where id = ${id}`)

    expect(await rejectedState(moved)).toBe('42501')
    expect(await ownerRow('conversations', id)).toEqual([
      expect.objectContaining({ tenant_id: A.id }),
    ])
  })

  it('B から見ても対称に分離される', async () => {
    expect(await query(B.id, selectAll('conversations'))).toEqual(only(B, 'conversations'))
  })

  it('withTenant を通さなければ何も読めない', async () => {
    const fresh = postgres(appUrl, { max: 1, prepare: false })
    try {
      for (const table of TABLES) {
        expect([...(await fresh`select id from ${fresh(table)}`)], table).toEqual([])
      }
    } finally {
      await fresh.end()
    }
  })

  it('テナントの設定は次の処理に残らない', async () => {
    const backendPid = sql`select pg_backend_pid() as pid`
    const [used] = await query(A.id, backendPid)
    // 設定が残るかは同じ接続でしか分からないので、直接の読み取りが同じ接続であることを確かめる
    const [direct] = await db.execute(backendPid)
    expect(direct.pid).toBe(used.pid)

    for (const table of TABLES) {
      // 一度設定した接続では app.tenant_id が空文字に戻り、UUID への変換が 22P02 になる
      const rows = await db.execute(selectAll(table)).then(
        (result) => [...result],
        (err: unknown) => {
          expect(sqlState(err), table).toBe('22P02')
          return []
        },
      )
      expect(rows, table).toEqual([])
    }

    for (const table of TABLES) {
      expect(await query(B.id, selectAll(table)), table).toEqual(only(B, table))
    }
  })

  it('並行して実行しても混ざらない', async () => {
    const runs = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? A : B))

    const results = await Promise.all(
      runs.map((t) =>
        withTenant(t.id, async (tx) => {
          const [{ pid }] = await tx.execute(sql`select pg_backend_pid() as pid, pg_sleep(0.02)`)
          return {
            pid,
            conversations: [...(await tx.execute(selectAll('conversations')))],
            messages: [...(await tx.execute(selectAll('messages')))],
          }
        }),
      ),
    )

    // 1 本の接続で順番に実行されただけではないことを確かめる
    expect(new Set(results.map((r) => r.pid)).size).toBeGreaterThan(1)
    results.forEach((result, i) => {
      expect(result.conversations).toEqual(only(runs[i], 'conversations'))
      expect(result.messages).toEqual(only(runs[i], 'messages'))
    })
  })

  it('途中で例外になれば変更が戻り、設定も残らない', async () => {
    const id = A.rows.conversations
    const failure = new Error('boom')

    await expect(
      withTenant(A.id, async (tx) => {
        const updated = await tx.execute(
          sql`update conversations set customer_name = 'changed' where id = ${id} returning id`,
        )
        expect([...updated]).toHaveLength(1)
        throw failure
      }),
    ).rejects.toBe(failure)

    expect(await ownerRow('conversations', id)).toEqual([
      expect.objectContaining({ customer_name: null }),
    ])
    expect(await query(B.id, selectAll('conversations'))).toEqual(only(B, 'conversations'))
  })

  it('UUID でないテナント ID では処理を実行しない', async () => {
    const fn = vi.fn(async () => {})

    expect(await rejectedState(withTenant('not-a-uuid', fn))).toBe('22P02')
    expect(fn).not.toHaveBeenCalled()
  })
})
