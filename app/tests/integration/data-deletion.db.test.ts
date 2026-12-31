// @vitest-environment node
// 実際の Postgres で、添付の削除に失敗したら DB の削除も戻ることを確かめる (#78)。
// TEST_DATABASE_URL (データベースを作れるロール) を指定したときだけ実行する (CI は指定して実行する)。
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npx vitest run db.test

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const ADMIN_URL = process.env.TEST_DATABASE_URL
const MIGRATIONS = path.resolve(__dirname, '../../src/server/db/migrations')

const TENANT = 'aaaaaaaa-aaaa-4aaa-9aaa-aaaaaaaaaaaa'
const PAGE = 'cccccccc-cccc-4ccc-9ccc-cccccccccccc'
const CONV = 'bbbbbbbb-bbbb-4bbb-9bbb-bbbbbbbbbbbb'

const mockDeleteMedia = vi.fn<(c: unknown) => Promise<number>>()
vi.mock('~/routes/api/data-deletion/-lib/delete-conversation-media', () => ({
  deleteConversationMedia: mockDeleteMedia,
  countConversationMedia: async () => 0,
  conversationMediaPrefix: (c: { id: string; tenantId: string }) => `${c.tenantId}/${c.id}/`,
}))

describe.skipIf(!ADMIN_URL)('deleteUserData (実 DB)', () => {
  const name = `deletion_test_${Date.now()}`
  let admin: ReturnType<typeof postgres>
  let sql: ReturnType<typeof postgres>
  let deleteUserData: typeof import('~/routes/api/data-deletion/-lib/delete-user-data').deleteUserData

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
    ;({ deleteUserData } = await import('~/routes/api/data-deletion/-lib/delete-user-data'))

    await sql`insert into tenants (id, slug, name, plan, status) values (${TENANT}, 't', 'T', 'free', 'active')`
    await sql`insert into connected_pages (id, tenant_id, page_id, page_name, page_access_token_encrypted, webhook_verify_token_ssm_key)
              values (${PAGE}, ${TENANT}, 'p', 'P', '\\x00', 'k')`
    await sql`insert into conversations (id, tenant_id, page_id, customer_psid) values (${CONV}, ${TENANT}, ${PAGE}, 'psid')`
    await sql`insert into messages (tenant_id, conversation_id, direction, body, message_type, timestamp)
              values (${TENANT}, ${CONV}, 'inbound', 'hello', 'text', now())`
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    await sql?.end()
    await admin?.unsafe(`drop database if exists ${name} with (force)`)
    await admin?.end()
  })

  const count = async (table: 'conversations' | 'messages' | 'deletion_log') =>
    Number((await sql`select count(*) from ${sql(table)}`)[0].count)

  it('添付の削除に失敗したら、行を残して例外にする', async () => {
    mockDeleteMedia.mockRejectedValueOnce(new Error('media_delete_failed'))

    await expect(deleteUserData('psid', 'salt')).rejects.toThrow('media_delete_failed')

    expect(await count('conversations')).toBe(1)
    expect(await count('messages')).toBe(1)
    expect(await count('deletion_log')).toBe(0)
  })

  it('CLI の確認のみでは何も変わらず、PSID と本文を出さない', async () => {
    const { createStore, runDeletion } = await import('~/server/ops/delete-user-data-cli')
    const { dbAdmin } = await import('~/server/db/client')
    const lines: string[] = []

    const code = await runDeletion(['--conversation', CONV], createStore(dbAdmin, 'salt'), {
      print: (l) => lines.push(l),
      ask: async () => CONV,
    })

    expect(code).toBe(0)
    expect(lines).toContain('メッセージ: 1 件')
    expect(lines.join('\n')).not.toMatch(/psid|hello/)
    expect(await count('conversations')).toBe(1)
    expect(await count('deletion_log')).toBe(0)
  })

  it('添付の削除に成功したら、行を消して記録を残す', async () => {
    mockDeleteMedia.mockResolvedValueOnce(1)

    await deleteUserData('psid', 'salt')

    expect(mockDeleteMedia).toHaveBeenLastCalledWith([{ id: CONV, tenantId: TENANT }], {
      deadline: expect.any(Number),
    })
    expect(await count('conversations')).toBe(0)
    expect(await count('messages')).toBe(0)
    expect(await count('deletion_log')).toBe(1)
  })
})
