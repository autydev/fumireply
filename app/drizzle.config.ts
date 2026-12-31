import { defineConfig } from 'drizzle-kit'

// migration は管理者の接続で実行する。DATABASE_URL (アプリ用) では代用しない。
const url = process.env.DATABASE_URL_SERVICE_ROLE
if (!url) throw new Error('DATABASE_URL_SERVICE_ROLE is required')

export default defineConfig({
  schema: './src/server/db/schema.ts',
  out: './src/server/db/migrations',
  dialect: 'postgresql',
  dbCredentials: {
    url,
  },
})
