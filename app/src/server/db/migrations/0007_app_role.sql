-- #181: アプリの普段の接続に使う一般ロール。RLS (tenant_isolation) が適用される。
-- ログインの許可とパスワードの設定は、migration の適用後に手作業で行う。
-- ロールはサーバー内の全 DB で共有されるので、すでにある場合や、別の DB の
-- migration と同時に作った場合 (unique_violation) はそのまま進む。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fumireply_app') THEN
    CREATE ROLE fumireply_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
EXCEPTION
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO fumireply_app;--> statement-breakpoint
-- tenants と deletion_log は管理者の接続だけが使うので許可しない。
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "connected_pages", "conversations", "messages", "ai_drafts", "draft_metrics"
  TO fumireply_app;
