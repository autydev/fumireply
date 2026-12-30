// 手動の削除依頼 (公開している削除手順の「方法 2」) を実行する CLI (#78)。
// 手順は docs/operations/data-deletion-manual.md。
//
//   npm run ops:delete-user-data -- --conversation <会話 ID>             確認のみ
//   npm run ops:delete-user-data -- --conversation <会話 ID> --execute   削除
//
// PSID、氏名、本文、接続先は、出力にもログにも出さない。

import { once } from 'node:events'
import { createInterface } from 'node:readline/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { count, eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import {
  conversationMediaPrefix,
  countConversationMedia,
  type ConversationRef,
} from '~/routes/api/data-deletion/-lib/delete-conversation-media'
import { deleteUserData, type DeleteUserDataResult } from '~/routes/api/data-deletion/-lib/delete-user-data'
import type { dbAdmin } from '~/server/db/client'
import * as schema from '~/server/db/schema'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const USAGE = '使い方: npm run ops:delete-user-data -- --conversation <会話 ID> [--execute]'

export interface DeletionStore {
  findPsid(conversationId: string): Promise<string | null>
  listConversations(psid: string): Promise<ConversationRef[]>
  countMessages(conversationIds: string[]): Promise<number>
  countMedia(conversations: ConversationRef[]): Promise<number>
  remove(psid: string): Promise<DeleteUserDataResult>
}

export interface CliIo {
  print(line: string): void
  ask(question: string): Promise<string>
}

export function createStore(db: typeof dbAdmin, hashSalt: string): DeletionStore {
  const { conversations, messages } = schema
  return {
    async findPsid(conversationId) {
      const [row] = await db
        .select({ psid: conversations.customerPsid })
        .from(conversations)
        .where(eq(conversations.id, conversationId))
      return row?.psid ?? null
    },
    listConversations: (psid) =>
      db
        .select({ id: conversations.id, tenantId: conversations.tenantId })
        .from(conversations)
        .where(eq(conversations.customerPsid, psid)),
    async countMessages(ids) {
      const [row] = await db.select({ n: count() }).from(messages).where(inArray(messages.conversationId, ids))
      return row.n
    },
    countMedia: countConversationMedia,
    // 手元で実行するので、添付の削除に時間の上限は設けない。
    remove: (psid) => deleteUserData(psid, hashSalt, { db, mediaBudgetMs: Infinity }),
  }
}

/** 終了コードを返す。0 件と会話 ID の不一致は失敗 (1)。 */
export async function runDeletion(argv: string[], store: DeletionStore, io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: { conversation: { type: 'string' }, execute: { type: 'boolean', default: false } },
  })
  const target = values.conversation?.trim().toLowerCase()
  if (!target || !UUID.test(target)) {
    io.print(USAGE)
    return 1
  }

  const nothing = () => {
    io.print('対象は 0 件です。何も削除していません。')
    return 1
  }

  const psid = await store.findPsid(target)
  if (psid === null) return nothing()
  const targets = await store.listConversations(psid)
  if (targets.length === 0) return nothing()

  io.print(`対象の会話: ${targets.length} 件`)
  for (const c of targets) io.print(`  会話 ${c.id} (テナント ${c.tenantId})`)
  io.print(`メッセージ: ${await store.countMessages(targets.map((c) => c.id))} 件`)
  io.print(`添付ファイル: ${await store.countMedia(targets)} 件`)

  if (!values.execute) {
    io.print('確認のみです。何も削除していません。削除するには --execute を付けます。')
    return 0
  }

  const answer = await io.ask('元に戻せません。削除するには、指定した会話 ID をもう一度入力してください: ')
  if (answer.trim().toLowerCase() !== target) {
    io.print('会話 ID が一致しないため、削除していません。')
    return 1
  }

  const result = await store.remove(psid)
  if (result.conversationCount === 0) return nothing()

  io.print(`削除しました: 会話 ${result.conversationCount} 件`)
  io.print(`確認コード: ${result.confirmationCode}`)
  io.print('5 分後に、次の S3 の配下が空であることを確認してください:')
  for (const c of targets) io.print(`  ${conversationMediaPrefix(c)}`)
  return 0
}

// 入力が閉じられた場合は空の回答にする (= 削除しない)。
async function askOnTerminal(question: string): Promise<string> {
  const readline = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await Promise.race([once(readline, 'close').then(() => ''), readline.question(question)])
  } finally {
    readline.close()
  }
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`環境変数 ${name} が設定されていません`)
  return value
}

async function main(argv: string[]): Promise<number> {
  let url: string
  let hashSalt: string
  try {
    url = requireEnv('DATABASE_URL_SERVICE_ROLE')
    requireEnv('MEDIA_BUCKET_NAME')
    hashSalt = argv.includes('--execute') ? requireEnv('DELETION_LOG_HASH_SALT') : ''
  } catch (err) {
    console.error((err as Error).message)
    return 1
  }

  let sql: ReturnType<typeof postgres> | undefined
  try {
    sql = postgres(url, { max: 1, prepare: false })
    return await runDeletion(argv, createStore(drizzle(sql, { schema }), hashSalt), {
      print: (line) => console.log(line),
      ask: askOnTerminal,
    })
  } catch (err) {
    // メッセージには PSID (クエリの引数) や接続先が入り得るので、種類だけを出す。
    const e = err as { name?: string; code?: string; cause?: { code?: string } }
    console.error(`失敗しました: ${e.cause?.code ?? e.code ?? e.name ?? 'unknown'}`)
    return 1
  } finally {
    await sql?.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
