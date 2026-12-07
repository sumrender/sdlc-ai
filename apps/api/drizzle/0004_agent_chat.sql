CREATE TABLE "agent_chat_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"agent_run_id" uuid NOT NULL,
	"seq" integer DEFAULT 0 NOT NULL,
	"item_key" text,
	"kind" text NOT NULL,
	"role" text DEFAULT 'assistant' NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"tool_name" text,
	"tool_status" text,
	"tool_input" jsonb DEFAULT null,
	"tool_output" text,
	"duration_ms" integer,
	"delivery" text,
	"skill_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_run_commands" ADD COLUMN "delivery" text;--> statement-breakpoint
ALTER TABLE "agent_run_commands" ADD COLUMN "skill_name" text;--> statement-breakpoint
ALTER TABLE "agent_run_commands" ADD COLUMN "skill_kind" text;--> statement-breakpoint
ALTER TABLE "task_sandboxes" ADD COLUMN "available_skills" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_chat_items_run_item_key" ON "agent_chat_items" USING btree ("agent_run_id","item_key") WHERE "agent_chat_items"."item_key" is not null;--> statement-breakpoint
CREATE INDEX "agent_chat_items_org_task_idx" ON "agent_chat_items" USING btree ("org_id","task_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_chat_items_run_seq_idx" ON "agent_chat_items" USING btree ("agent_run_id","seq");--> statement-breakpoint
ALTER TABLE "agent_chat_items" ADD CONSTRAINT "agent_chat_items_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_chat_items" ADD CONSTRAINT "agent_chat_items_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_chat_items" ADD CONSTRAINT "agent_chat_items_org_run_fk" FOREIGN KEY ("org_id","agent_run_id") REFERENCES "public"."agent_runs"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sdlc_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE agent_chat_items TO sdlc_app';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "agent_chat_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_chat_items" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "agent_chat_items"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );
