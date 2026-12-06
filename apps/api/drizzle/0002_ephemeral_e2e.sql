CREATE TABLE "e2e_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"trigger_source" text DEFAULT 'api' NOT NULL,
	"ref" text NOT NULL,
	"commit_sha" text,
	"pull_request_number" integer,
	"component_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"capture" jsonb NOT NULL,
	"grep" text,
	"spec_paths" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"post_pr_comment" boolean DEFAULT false NOT NULL,
	"status" "run_status" DEFAULT 'QUEUED' NOT NULL,
	"execution_ref" text,
	"config_hash" text NOT NULL,
	"config_snapshot" jsonb NOT NULL,
	"exit_code" integer,
	"passed" integer,
	"failed" integer,
	"skipped" integer,
	"duration_ms" integer,
	"summary_markdown" text,
	"command_results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"timeout_sec" integer DEFAULT 1800 NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "e2e_run_artifacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"e2e_run_id" uuid NOT NULL,
	"component_id" text,
	"type" "artifact_type" NOT NULL,
	"name" text NOT NULL,
	"storage_key" text NOT NULL,
	"content_type" text DEFAULT 'application/octet-stream' NOT NULL,
	"size_bytes" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "e2e_run_org_id_key" ON "e2e_runs" USING btree ("org_id","id");--> statement-breakpoint
CREATE INDEX "e2e_runs_org_project_created_idx" ON "e2e_runs" USING btree ("org_id","project_id","created_at");--> statement-breakpoint
CREATE INDEX "e2e_runs_status_idx" ON "e2e_runs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "e2e_run_artifacts_org_run_idx" ON "e2e_run_artifacts" USING btree ("org_id","e2e_run_id");--> statement-breakpoint
CREATE INDEX "e2e_run_artifacts_run_idx" ON "e2e_run_artifacts" USING btree ("e2e_run_id");--> statement-breakpoint
ALTER TABLE "e2e_runs" ADD CONSTRAINT "e2e_runs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "e2e_runs" ADD CONSTRAINT "e2e_runs_org_project_fk" FOREIGN KEY ("org_id","project_id") REFERENCES "public"."projects"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "e2e_run_artifacts" ADD CONSTRAINT "e2e_run_artifacts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "e2e_run_artifacts" ADD CONSTRAINT "e2e_run_artifacts_org_run_fk" FOREIGN KEY ("org_id","e2e_run_id") REFERENCES "public"."e2e_runs"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sdlc_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE e2e_runs, e2e_run_artifacts TO sdlc_app';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "e2e_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "e2e_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "e2e_runs"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint
ALTER TABLE "e2e_run_artifacts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "e2e_run_artifacts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "e2e_run_artifacts"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );
