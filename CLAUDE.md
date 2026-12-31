<!-- SPECKIT START -->
Active feature plan: [specs/010-outbound-media/plan.md](specs/010-outbound-media/plan.md)

Related artifacts (same directory):
- spec.md — feature specification (issue #82: オペレーターが返信フォームから画像 (jpeg/png/gif/webp、1 送信 1 枚、25MB) を顧客の Messenger に送信。テキスト+画像は 2 通逐次送信。送信時に attachments を自前記録し outbound バブルに表示)
- research.md — design decisions (D1 ブラウザ→S3 直接 presigned PUT / D2 outbound キー `{tenantId}/{conversationId}/outbound/{uuid}/0` / D3 Send API payload.url に presigned GET / D4 2 通逐次 + 全体時間予算 22s で pending 放置防止 / D5 25MB・webp は実機検証 / D7 echo 整合は既存機構)
- data-model.md — DB スキーマ変更ゼロ。outbound の attachments 値パターン、Pre-upload は S3 のみ (テーブルなし)、不変条件 5 つ
- contracts/outbound-media.md — 定数 / createUploadUrlFn / sendReplyFn 拡張 (parts・後方互換) / Meta 画像ペイロード / UI 状態機械 / ログ 3 イベント / IAM PutObject + S3 CORS 差分
- quickstart.md — terraform (IAM+CORS) → app のデプロイ順序、手動検証 8 項目 (webp 可否含む)、Logs Insights クエリ、孤児オブジェクト確認

Predecessors:
- [specs/009-media-attachments/plan.md](specs/009-media-attachments/plan.md) — 受信側メディアの S3 永続保存 + スレッド表示。attachments JSONB・presign 配信・表示コンポーネント・media バケットを 010 が再利用。
- [specs/008-fix-ai-worker-timestamp/plan.md](specs/008-fix-ai-worker-timestamp/plan.md) — ai-worker の `max(timestamp)` 型不一致クラッシュ修正。時間予算で pending 放置を防ぐ思想を 010 D4 が踏襲。
- [specs/006-message-echoes-ingest/plan.md](specs/006-message-echoes-ingest/plan.md) — `message_echoes` で外部送信を取り込み。009 で echo 経路の添付も保存対象になり「非テキスト body=''」方針を更新。
- [specs/005-draft-regenerate-oneoff/plan.md](specs/005-draft-regenerate-oneoff/plan.md) — AI 下書きのワンオフ再生成。echo 経路は ai_drafts と非干渉。
- [specs/004-batch-draft-unanswered/plan.md](specs/004-batch-draft-unanswered/plan.md) — 会話スコープのアクティブ下書き 1 件モデル + 未返信バッチ。006 で外部送信が境界に正しく入る。
- [specs/003-customer-context-and-settings/plan.md](specs/003-customer-context-and-settings/plan.md) — 永続 custom_prompt / DraftSettingsEditor / 5 段プロンプト合成。
- [specs/002-app-review-submission/plan.md](specs/002-app-review-submission/plan.md) — Connect Page UI + Paraglide JS i18n。
- [specs/001-mvp-app-review/plan.md](specs/001-mvp-app-review/plan.md) — MVP for the underlying Messenger inbox + AI draft pipeline.

Read the current plan for technology stack, project structure, and workflow conventions before starting implementation work.
<!-- SPECKIT END -->

## 運用ルール (#149、2026-12-29 本人決定)

### 人の判断を挟むこと
- エージェントの動き方と Bedrock 周りは、勝手に進めない。生成層の切替、プロンプト変更、自動送信の解禁、モデル選択は、**実装の前に本人へ確認する**

### 人間必須パス
次に触れる PR は本人の指示を待つ。パスは目安で、一覧にないファイルでも内容が当てはまれば同じ扱い。
- 認証: `app/src/routes/(auth)/`、`app/src/server/middleware/auth-middleware.ts`、`app/src/server/services/auth*.ts` と `crypto.ts`、`app/src/server/fns/logout.fn.ts`
- Facebook 接続とトークンの扱い: `app/src/routes/(app)/onboarding/connect-page/-lib/`
- テナント分離: `with-tenant.ts`（`app/src/server/db/`、`webhook/src/db/`、`ai-worker/src/db/`）
- webhook 署名: `webhook/src/signature.ts`、`app/src/routes/api/data-deletion/`（署名の検証）、`webhook/src/handler.ts` の署名検証の呼び出し（`verifySignature`）とトークンの復号（`decryptToken`）
- migration: `app/src/server/db/migrations/`
- terraform: `terraform/`
- workflow と GitHub の設定: `.github/`（workflow、dependabot、Copilot の指示、Issue テンプレートを含む）
- このルール自体とエージェントの設定: `CLAUDE.md`、`.claude/`、`docs/operations/deploy-safety.md`
- プロンプト: `ai-worker/src/prompt.ts`、`ai-worker/src/handler.ts` と `summary.ts` と `app/src/server/services/anthropic.ts` のプロンプト組み立て
- Bedrock・生成層・モデル: モデル ID の指定（上の 3 ファイルと `terraform/modules/ai-worker-lambda/`）、Bedrock への切替
- 依存のメジャー更新

### 軽い PR のマージ
次の 3 条件をすべて満たす PR は、布丁 (Muse) の判断でマージできる。満たさない PR は本人の指示を待つ。
1. 人間必須パスに触れていない
2. 作成者ではない 2 者のレビューが今の head で完了していて、どちらも高と中が 0 件
   - Claude 作成の PR は Claude のレビュー役と布丁、布丁作成の PR は Claude のレビュー役と作業側の Claude
   - 実装者が Claude Code で、布丁は PR を作成しただけの場合は、布丁のレビューを「作成者ではない 2 者」の 1 者として数える（2026-12-31 本人決定）
   - 作成者自身の確認と、作成者が起動した AI のレビューは数えない
   - レビューコメントに対象の commit を書く
   - 中以上を指摘したレビュアーが、修正後の head で解消を確認している
   - Claude と布丁のレビューで高と中が 0 件になった後、Copilot（Balanced）に Request して最終確認する。再レビューは 1 回まで。Copilot は 2 者の代わりではなく、3 者目の最終確認（2026-12-31 本人決定）
3. CI が成功。`webhook/` か `ai-worker/` を変えた場合は、その型チェックとテストの成功結果も PR にある（CI は実行しないため）

`main` へのマージは本番に自動デプロイされる。

### 安全網
- AI の下書きは全件、人が承認してから送る（現状維持）
- レビューは二重（作成者ではない 2 者。担当と数え方は「軽い PR のマージ」の条件 2）
- 書き込みは承認カードのある経路を使う（現状維持。Worker で迂回しない）
- デプロイ後の監視、本番スモークテスト、revert の手順: [docs/operations/deploy-safety.md](docs/operations/deploy-safety.md)。自己修復の担当は PR の作者

### Issue の受入基準
- Issue には、テスト・画面確認・ログのどれで判定するかが分かる受入基準を書く。Web 画面はテンプレート (`.github/ISSUE_TEMPLATE/`) で必須。API で作る Issue はテンプレートを通らないので、本文に「受入基準」の節を自分で入れる

<!-- INTENT-SKILLS START -->
# TanStack Intent — Agent Skills (auto-loaded from node_modules)

These skill mappings are maintained via `npx @tanstack/intent@latest install`. When Claude works on a task matching a `task:` keyword below, it should load the corresponding `SKILL.md` from `app/node_modules/` into context before implementing. Run `cd app && npx @tanstack/intent@latest list` to see all available skills and re-run `install` after adding/updating TanStack packages.

skills:
  - task: "TanStack Start project setup, createStart, StartClient, StartServer, React-specific imports, useServerFn"
    load: "app/node_modules/@tanstack/react-start/skills/react-start/SKILL.md"
  - task: "React Server Components in TanStack Start, RSC, renderServerComponent, Composite Components"
    load: "app/node_modules/@tanstack/react-start/skills/react-start/server-components/SKILL.md"
  - task: "TanStack Router core concepts, route trees, createRouter, createRoute, file naming conventions"
    load: "app/node_modules/@tanstack/router-core/skills/router-core/SKILL.md"
  - task: "Route protection, beforeLoad, redirect(), authenticated layouts, RBAC, auth context"
    load: "app/node_modules/@tanstack/router-core/skills/router-core/auth-and-guards/SKILL.md"
  - task: "TanStack Router code splitting, .lazy.tsx, createLazyFileRoute, lazyRouteComponent"
    load: "app/node_modules/@tanstack/router-core/skills/router-core/code-splitting/SKILL.md"
  - task: "TanStack Router data loading, loader, loaderDeps, staleTime, pendingComponent, errorComponent, router context DI"
    load: "app/node_modules/@tanstack/router-core/skills/router-core/data-loading/SKILL.md"
  - task: "TanStack Router navigation, Link, useNavigate, router.navigate, preloading, scroll restoration"
    load: "app/node_modules/@tanstack/router-core/skills/router-core/navigation/SKILL.md"
  - task: "notFound(), notFoundComponent, errorComponent, CatchBoundary, route masking"
    load: "app/node_modules/@tanstack/router-core/skills/router-core/not-found-and-errors/SKILL.md"
  - task: "Dynamic path segments $paramName, splat routes, optional params, useParams"
    load: "app/node_modules/@tanstack/router-core/skills/router-core/path-params/SKILL.md"
  - task: "validateSearch, search param validation with Zod/Valibot, search middlewares, loaderDeps"
    load: "app/node_modules/@tanstack/router-core/skills/router-core/search-params/SKILL.md"
  - task: "TanStack Router SSR, streaming, RouterClient/RouterServer, createRequestHandler, HeadContent/Scripts, head option"
    load: "app/node_modules/@tanstack/router-core/skills/router-core/ssr/SKILL.md"
  - task: "TanStack Router type safety, Register, from narrowing, getRouteApi, LinkProps"
    load: "app/node_modules/@tanstack/router-core/skills/router-core/type-safety/SKILL.md"
  - task: "TanStack Router bundler plugin, route generation, autoCodeSplitting, routesDirectory"
    load: "app/node_modules/@tanstack/router-plugin/skills/router-plugin/SKILL.md"
  - task: "TanStack Start core, tanstackStart() Vite plugin, getRouter, root route document shell, routeTree.gen.ts"
    load: "app/node_modules/@tanstack/start-client-core/skills/start-core/SKILL.md"
  - task: "TanStack Start deployment, Cloudflare/Netlify/Vercel/Node, selective SSR, SPA mode, static prerendering, ISR"
    load: "app/node_modules/@tanstack/start-client-core/skills/start-core/deployment/SKILL.md"
  - task: "TanStack Start execution model, isomorphic-by-default, createServerOnlyFn, createClientOnlyFn, ClientOnly, useHydrated, env var safety"
    load: "app/node_modules/@tanstack/start-client-core/skills/start-core/execution-model/SKILL.md"
  - task: "createMiddleware, request middleware, server function middleware, next({ context }), sendContext, createStart global middleware"
    load: "app/node_modules/@tanstack/start-client-core/skills/start-core/middleware/SKILL.md"
  - task: "createServerFn GET/POST, inputValidator Zod, useServerFn, getRequest/setResponseHeader, throw redirect, FormData, .server.ts file organization"
    load: "app/node_modules/@tanstack/start-client-core/skills/start-core/server-functions/SKILL.md"
  - task: "TanStack Start server routes, server property on createFileRoute, GET/POST/PUT/DELETE handlers, createHandlers, API routes"
    load: "app/node_modules/@tanstack/start-client-core/skills/start-core/server-routes/SKILL.md"
  - task: "TanStack Start server runtime, createStartHandler, getRequest, setCookie/getCookie, useSession, AsyncLocalStorage context"
    load: "app/node_modules/@tanstack/start-server-core/skills/start-server-core/SKILL.md"
  - task: "Virtual file routes, rootRoute, index, route, layout, physical, defineVirtualSubtreeConfig, programmatic route tree"
    load: "app/node_modules/@tanstack/virtual-file-routes/skills/virtual-file-routes/SKILL.md"
<!-- INTENT-SKILLS END -->
