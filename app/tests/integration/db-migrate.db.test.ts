// @vitest-environment node
// db:migrate が管理者の接続だけを使うことを確かめる (#181)。接続するテストは
// TEST_DATABASE_URL (データベースを作れるロール) を指定したときだけ実行する。
//   TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres npx vitest run db.test

import { execFile } from 'node:child_process'
import { createServer, type AddressInfo, type Server } from 'node:net'
import path from 'node:path'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ADMIN_URL = process.env.TEST_DATABASE_URL
const APP_DIR = path.resolve(__dirname, '../..')

// 空文字も渡すことで、手元の .env の値が読み込まれないようにする。
function migrate(env: { DATABASE_URL: string; DATABASE_URL_SERVICE_ROLE: string }) {
  return new Promise<{ ok: boolean; output: string }>((resolve) => {
    execFile(
      process.execPath,
      [path.join(APP_DIR, 'node_modules/drizzle-kit/bin.cjs'), 'migrate'],
      { cwd: APP_DIR, env: { ...process.env, ...env }, timeout: 60_000 },
      (error, stdout, stderr) => resolve({ ok: !error, output: stdout + stderr }),
    )
  })
}

describe('db:migrate の接続先', () => {
  // DATABASE_URL の接続先。一度でも接続されたら数える。
  let decoy: Server
  let decoyUrl: string
  let decoyConnections = 0

  beforeAll(async () => {
    decoy = createServer((socket) => {
      decoyConnections++
      socket.destroy()
    })
    await new Promise<void>((resolve) => decoy.listen(0, '127.0.0.1', resolve))
    decoyUrl = `postgres://postgres@127.0.0.1:${(decoy.address() as AddressInfo).port}/postgres`
  })

  afterAll(async () => {
    await new Promise((resolve) => decoy.close(resolve))
  })

  it('DATABASE_URL_SERVICE_ROLE が未設定なら、接続せずにエラーになる', async () => {
    const result = await migrate({ DATABASE_URL: decoyUrl, DATABASE_URL_SERVICE_ROLE: '' })
    expect(result.ok).toBe(false)
    expect(result.output).toContain('DATABASE_URL_SERVICE_ROLE is required')
    expect(decoyConnections).toBe(0)
  }, 90_000)

  describe.skipIf(!ADMIN_URL)('実 DB', () => {
    const name = `migrate_test_${Date.now()}`
    let admin: ReturnType<typeof postgres>
    let url: URL

    beforeAll(async () => {
      admin = postgres(ADMIN_URL!, { max: 1 })
      await admin.unsafe(`create database ${name}`)
      url = new URL(ADMIN_URL!)
      url.pathname = `/${name}`
    })

    afterAll(async () => {
      await admin?.unsafe(`drop database if exists ${name} with (force)`)
      await admin?.end()
    })

    it('DATABASE_URL_SERVICE_ROLE だけで migration が成功する', async () => {
      const result = await migrate({
        DATABASE_URL: '',
        DATABASE_URL_SERVICE_ROLE: url.toString(),
      })
      expect(result.ok, result.output).toBe(true)

      const sql = postgres(url.toString(), { max: 1 })
      try {
        const [row] = await sql`select to_regclass('public.tenants') is not null as created`
        expect(row?.created).toBe(true)
      } finally {
        await sql.end()
      }
    }, 90_000)
  })
})
