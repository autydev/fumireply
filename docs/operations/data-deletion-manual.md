# 手動のデータ削除（メールでの依頼）

公開している削除手順（`/data-deletion`）の「方法 2」で依頼が来たときの手順です。削除は元に戻せません（media バケットはバージョニングなし）。

Meta の削除コールバックの `user_id` はアプリスコープ ID で、Messenger で問い合わせただけの顧客の PSID とは一致しません（コールバックで一致しないと、ログに `data_deletion_no_match` が出ます）。顧客の会話の削除は、この手順で行います。

## 1. 本人確認と対象の特定

メールだけでは、依頼者がどの会話の相手かは分かりません。

1. 依頼者に、削除したい Facebook アカウントから対象のページへ、こちらが指定する合言葉（依頼ごとに新しく作る）を Messenger で送ってもらう
2. 受信トレイで合言葉が届いた会話を開き、URL の `/threads/<会話 ID>` を控える

合言葉が届いた会話が対象です。届かない場合は削除しません。

## 2. 準備

本番の接続情報を使います。自分の端末で実行し、値を画面、ログ、Issue に貼らないでください。

```bash
cd app && npm ci && npm run paraglide:compile
export AWS_REGION=ap-northeast-1
ssm() { aws ssm get-parameter --name "$1" --with-decryption --query 'Parameter.Value' --output text; }
export DATABASE_URL_SERVICE_ROLE="$(ssm /fumireply/review/supabase/db-url-service-role)"
export DELETION_LOG_HASH_SALT="$(ssm /fumireply/review/deletion-log/hash-salt)"
export MEDIA_BUCKET_NAME=fumireply-review-media
```

AWS の権限は、SSM の読み取りと、media バケットの一覧・削除が必要です。

## 3. 確認してから削除する

```bash
# 確認のみ（何も変わらない）
npm run ops:delete-user-data -- --conversation <会話 ID>

# 件数と会話 ID に間違いがなければ削除（会話 ID の再入力を求められる）
npm run ops:delete-user-data -- --conversation <会話 ID> --execute
```

- PSID は Facebook ページごとに違うため、1 回の実行で消えるのは 1 ページ分です。複数のページに連絡した人の依頼では、ページごとに「1. 本人確認と対象の特定」を行い、会話 ID ごとに実行します。確認コードもそれぞれ出るので、返信にはすべて書きます
- 対象が 0 件のときは、異常終了します。依頼者に完了を返信しないでください
- 失敗した場合、DB は元のままです。添付は一部が消えていることがあります。原因を直して、もう一度実行してください
- 削除の 5 分後（アップロード URL の有効期限）に、表示された配下が空であることを確認します: `aws s3 ls "s3://$MEDIA_BUCKET_NAME/<配下>" --recursive`。残っていれば `aws s3 rm` で消します
- 終わったら `unset DATABASE_URL_SERVICE_ROLE DELETION_LOG_HASH_SALT`

## 4. 依頼者への返信

公開手順では、メール受領から 5 営業日以内です。

> ご依頼のデータの削除が完了しました。
> 確認コード: <表示されたコード>
> 削除状況: https://review.fumireply.ecsuite.work/data-deletion-status/<表示されたコード>

`deletion_log` には、PSID のハッシュ、日時、確認コードだけが残ります。
