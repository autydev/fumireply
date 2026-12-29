# Graph API / JS SDK のバージョン更新手順

現在のバージョンは **v27.0** (#124)。定数は 4 箇所に分かれていて、まとめて変える。

## 1. 影響を調べる

Meta の変更履歴で、今の版から新しい版までの破壊的変更を確認し、Issue に記録する（URL と影響の有無）。

- https://developers.facebook.com/documentation/development/graph-api/changelog

## 2. コードを変える

| ファイル | 定数 |
|---|---|
| `webhook/src/handler.ts` | `GRAPH_API_BASE` |
| `app/src/server/services/messenger.ts` | `META_API_BASE` |
| `app/src/server/services/facebook.ts` | `GRAPH_API_BASE` |
| `app/src/lib/facebook-sdk.ts` | `SDK_VERSION` |

テストの URL も同じ版にする。

- `app/src/test/msw/facebook-handlers.ts`
- `app/src/server/services/messenger.test.ts`
- `app/src/routes/(app)/threads/$id/-lib/send-reply.fn.test.ts`
- `app/tests/integration/send-reply.test.ts`

古い版が残っていないかは `git grep -n 'v27\.0' -- app/src app/tests webhook/src` の `v27.0` を今の版に置き換えて確認する。

## 3. テストする

`app/` と `webhook/` の両方で型チェックとテストを実行する（`webhook/` のテストは CI で動かない）。

## 4. Meta ダッシュボード

webhook のバージョンは、コードとは別にアプリのダッシュボードで決まる。現在の値を記録し、上げる場合は受信側のスキーマ（`webhook/src/handler.ts` の zod）と突き合わせる。

## 5. デプロイ後に本番で確認する

- ログインとページ接続（`FB.init`、トークン交換、`me/accounts`、`subscribed_apps`）
- 顧客名の取得
- テキストと画像の送信、24 時間を過ぎた場合のエラー表示
- 応答ヘッダー `facebook-api-version` が新しい版になっている

全体の確認と戻し方は [deploy-safety.md](./deploy-safety.md)。
