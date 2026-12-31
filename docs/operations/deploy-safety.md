# デプロイ後の確認と戻し方

`main` へのマージで Deploy App（`.github/workflows/deploy-app.yml`）が動き、4 つの Lambda（app、webhook、ai-worker、keep-alive）と静的ファイルが本番 (review 環境) に自動で反映される (#149)。

## マージ前

- CI は app の typecheck / lint / test / build と、`webhook/`、`ai-worker/`、`keep-alive/` の typecheck / test を実行する。実 DB テスト (`*.db.test.ts`) も使い捨ての Postgres で実行する

## デプロイ後の監視

1. `main` の CI と Deploy App が成功したことを確認する
2. CloudWatch Logs で、デプロイ後のエラーを確認する（保持は 30 日。keep-alive だけ 365 日）
   - `/aws/lambda/fumireply-review-app`
   - `/aws/lambda/fumireply-review-webhook`
   - `/aws/lambda/fumireply-review-ai-worker`
   - `/aws/lambda/fumireply-review-keep-alive`（1 日 1 回の実行。DB に接続できないことに気づくための処理）
3. CloudWatch で、上の 4 つの Lambda の `Errors` メトリクスが、デプロイ後に 0 であることを確認する
4. 不具合の検知は、1 時間ごとの定期確認（現状維持）

## 本番スモークテスト（手動）

自動化はまだない。**テスト用のアカウントだけを使う**（実際の顧客には送らない）。

1. ログインして、受信トレイが開く
2. テスト用アカウントから Page にメッセージを送り、受信トレイに出る（目安 30 秒以内）
3. スレッドを開き、AI の下書きが出る（目安 60 秒以内）
4. 下書きを確認して送信し、テスト用アカウントの Messenger に届く

画面に関係する変更では、該当の画面も確認する。

## 戻し方 (revert)

1. 原因の PR を GitHub の「Revert」ボタンで取り消す PR にする（コマンドなら `git revert -m 1 <マージコミット>`）
2. CI の成功を確認してマージする。Deploy App が取り消し後のコードを反映する
3. 上のスモークテストで直ったことを確認し、元の Issue に記録する

**注意**

- **migration は戻らない。** 列の追加などを含む PR は、古いコードが新しいスキーマで動くかを確認する。スキーマを戻す場合は別の migration を作る
- **terraform は戻らない。** 取り消した後に `terraform apply` が必要
- 急ぐ場合は、直前に成功した Deploy App の実行を GitHub の画面から再実行すると、その時点のコードが反映される（この手順は未実施）。`main` は変わらないので、次のマージの前に必ず revert する

不具合の修正と revert の PR は、原因の PR の作者が担当する（Claude Code が作った PR は Claude Code 側）。
