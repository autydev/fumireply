-- P0 週次集計クエリ (#113)。週は日本時間の月曜始まり。
-- RLS を越えて全テナントを集計するため service role で実行する。

-- 1. 修正率
SELECT tenant_id,
       date_trunc('week', outcome_at AT TIME ZONE 'Asia/Tokyo')::date AS week,
       model, prompt_version,
       count(*) AS sent,
       round(avg((coalesce(severity_manual, severity_auto) >= 1)::int), 3) AS edit_rate,
       round(avg((coalesce(severity_manual, severity_auto) >= 2)::int), 3) AS substantive_rate,
       round(avg((coalesce(severity_manual, severity_auto)  = 3)::int), 3) AS factual_rate
  FROM draft_metrics
 WHERE outcome = 'sent' AND presented_at IS NOT NULL
 GROUP BY 1, 2, 3, 4
 ORDER BY 1, 2, 3, 4;

-- 2. 破棄率と評価
SELECT tenant_id,
       date_trunc('week', created_at AT TIME ZONE 'Asia/Tokyo')::date AS week,
       count(*) AS generated,
       count(*) FILTER (WHERE presented_at IS NOT NULL) AS presented,
       round(count(*) FILTER (WHERE outcome = 'discarded' AND presented_at IS NOT NULL)::numeric
             / nullif(count(*) FILTER (WHERE outcome IN ('sent','discarded')
                                         AND presented_at IS NOT NULL), 0), 3) AS discard_rate,
       count(*) FILTER (WHERE rating = 1)  AS thumbs_up,
       count(*) FILTER (WHERE rating = -1) AS thumbs_down
  FROM draft_metrics
 GROUP BY 1, 2
 ORDER BY 1, 2;

-- 3. 分母に入らない送信
SELECT m.tenant_id,
       date_trunc('week', m.timestamp AT TIME ZONE 'Asia/Tokyo')::date AS week,
       count(*) FILTER (WHERE m.sent_by_auth_uid IS NULL) AS external_sends,
       count(*) FILTER (WHERE m.sent_by_auth_uid IS NOT NULL AND m.message_type = 'image')
         AS image_sends,
       count(*) FILTER (WHERE m.sent_by_auth_uid IS NOT NULL AND m.message_type = 'text'
                          AND d.id IS NULL) AS typed_without_draft
  FROM messages m
  LEFT JOIN draft_metrics d ON d.sent_message_id = m.id
 WHERE m.direction = 'outbound' AND m.send_status = 'sent'
 GROUP BY 1, 2
 ORDER BY 1, 2;

-- 4. 目視対象 (直近 7 日の重大度 2 で未判定)
SELECT id, tenant_id, outcome_at, draft_masked, sent_masked
  FROM draft_metrics
 WHERE outcome = 'sent' AND severity_auto = 2 AND severity_manual IS NULL
   AND outcome_at >= now() - interval '7 days'
 ORDER BY outcome_at;

-- 5. 90 日を過ぎた本文の削除
UPDATE draft_metrics
   SET draft_masked = NULL, sent_masked = NULL, instruction_masked = NULL,
       fp_norm = NULL, fp_loose = NULL, fp_facts = NULL
 WHERE created_at < now() - interval '90 days'
   AND (draft_masked IS NOT NULL OR sent_masked IS NOT NULL OR instruction_masked IS NOT NULL
        OR fp_norm IS NOT NULL);
