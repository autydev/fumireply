CREATE TABLE "draft_metrics" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"draft_id" uuid,
	"trigger_type" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"model" text,
	"prompt_version" text NOT NULL,
	"price_guide_data_as_of" date,
	"price_guide_data_as_of_source" text,
	"price_guide_hash" text,
	"settings_hash" text,
	"masking_version" text NOT NULL,
	"classifier_version" text,
	"category" text,
	"unanswered_message_ids" uuid[] DEFAULT '{}' NOT NULL,
	"history_message_ids" uuid[] DEFAULT '{}' NOT NULL,
	"summary_used" boolean DEFAULT false NOT NULL,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"latency_ms" integer,
	"instruction_masked" text,
	"draft_masked" text,
	"fp_norm" text,
	"fp_loose" text,
	"fp_facts" text,
	"presented_at" timestamp with time zone,
	"outcome" text,
	"outcome_at" timestamp with time zone,
	"sent_message_id" uuid,
	"sent_masked" text,
	"severity_auto" smallint,
	"severity_manual" smallint,
	"rating" smallint,
	CONSTRAINT "draft_metrics_trigger_type" CHECK ("draft_metrics"."trigger_type" IN ('auto', 'regenerate')),
	CONSTRAINT "draft_metrics_category" CHECK ("draft_metrics"."category" IN ('price', 'purchase', 'product', 'shipping', 'stock', 'other')),
	CONSTRAINT "draft_metrics_outcome" CHECK ("draft_metrics"."outcome" IN ('sent', 'discarded', 'superseded')),
	CONSTRAINT "draft_metrics_severity_auto" CHECK ("draft_metrics"."severity_auto" BETWEEN 0 AND 3),
	CONSTRAINT "draft_metrics_severity_manual" CHECK ("draft_metrics"."severity_manual" BETWEEN 0 AND 3),
	CONSTRAINT "draft_metrics_rating" CHECK ("draft_metrics"."rating" IN (-1, 1))
);
--> statement-breakpoint
ALTER TABLE "connected_pages" ADD COLUMN "price_guide_data_as_of" date;--> statement-breakpoint
ALTER TABLE "connected_pages" ADD COLUMN "price_guide_data_as_of_source" text;--> statement-breakpoint
ALTER TABLE "draft_metrics" ADD CONSTRAINT "draft_metrics_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft_metrics" ADD CONSTRAINT "draft_metrics_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft_metrics" ADD CONSTRAINT "draft_metrics_draft_id_ai_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."ai_drafts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft_metrics" ADD CONSTRAINT "draft_metrics_sent_message_id_messages_id_fk" FOREIGN KEY ("sent_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "draft_metrics_tenant_created_idx" ON "draft_metrics" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "draft_metrics_conversation_idx" ON "draft_metrics" USING btree ("conversation_id");--> statement-breakpoint
ALTER TABLE "draft_metrics" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "draft_metrics"
  FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
