-- P0 計測の保存スキーマ (#113)。承認済み。実装時は Drizzle のマイグレーションにする。

ALTER TABLE ai_drafts ADD COLUMN original_body text;               -- 送信/破棄/置換で NULL に戻す
ALTER TABLE connected_pages ADD COLUMN price_guide_data_as_of date;
ALTER TABLE connected_pages ADD COLUMN price_guide_data_as_of_source text
  CHECK (price_guide_data_as_of_source IN ('operator','updated_at'));

CREATE TABLE draft_metrics (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),  -- 下書きの版の ID
  tenant_id              uuid NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
  conversation_id        uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  draft_id               uuid REFERENCES ai_drafts(id) ON DELETE SET NULL,
  trigger_type           text NOT NULL CHECK (trigger_type IN ('auto','regenerate')),
  created_at             timestamptz NOT NULL DEFAULT now(),

  model                  text,
  prompt_version         text NOT NULL,
  price_guide_data_as_of date,
  price_guide_data_as_of_source text
                           CHECK (price_guide_data_as_of_source IN ('operator','updated_at')),
  price_guide_hash       text,
  settings_hash          text,
  masking_version        text NOT NULL,
  classifier_version     text,
  category               text CHECK (category IN
                           ('price','purchase','product','shipping','stock','other')),

  unanswered_message_ids uuid[] NOT NULL DEFAULT '{}',
  history_message_ids    uuid[] NOT NULL DEFAULT '{}',
  summary_used           boolean NOT NULL DEFAULT false,
  prompt_tokens          integer,
  completion_tokens      integer,
  latency_ms             integer,

  instruction_masked     text,
  draft_masked           text,
  presented_at           timestamptz,
  outcome                text CHECK (outcome IN ('sent','discarded','superseded')),
  outcome_at             timestamptz,
  sent_message_id        uuid REFERENCES messages(id) ON DELETE SET NULL,
  sent_masked            text,
  severity_auto          smallint CHECK (severity_auto BETWEEN 0 AND 3),
  severity_manual        smallint CHECK (severity_manual BETWEEN 0 AND 3),
  rating                 smallint CHECK (rating IN (-1, 1))
);

CREATE INDEX draft_metrics_tenant_created_idx ON draft_metrics (tenant_id, created_at);
CREATE INDEX draft_metrics_conversation_idx ON draft_metrics (conversation_id);

ALTER TABLE draft_metrics ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON draft_metrics
  FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
