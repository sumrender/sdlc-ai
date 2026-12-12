CREATE TABLE "project_repos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"key" text NOT NULL,
	"owner" text NOT NULL,
	"repo" text NOT NULL,
	"default_branch" text DEFAULT 'main' NOT NULL,
	"github_installation_id" uuid,
	"is_primary" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_repos" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"project_repo_id" uuid NOT NULL,
	"branch_name" text,
	"base_sha" text,
	"head_sha" text,
	"pull_request_number" integer,
	"pull_request_url" text,
	"merged_commit_sha" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "repo_snapshot" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "project_repos_org_id_key" ON "project_repos" USING btree ("org_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_repos_project_key_key" ON "project_repos" USING btree ("project_id","key") WHERE "project_repos"."removed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "project_repos_project_primary_key" ON "project_repos" USING btree ("project_id") WHERE "project_repos"."is_primary" and "project_repos"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "project_repos_org_project_idx" ON "project_repos" USING btree ("org_id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_repos_org_id_key" ON "task_repos" USING btree ("org_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_repos_task_repo_key" ON "task_repos" USING btree ("task_id","project_repo_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_repos_repo_pull_request_number_key" ON "task_repos" USING btree ("project_repo_id","pull_request_number") WHERE "task_repos"."pull_request_number" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "task_repos_repo_branch_name_key" ON "task_repos" USING btree ("project_repo_id","branch_name") WHERE "task_repos"."branch_name" is not null;--> statement-breakpoint
CREATE INDEX "task_repos_org_task_idx" ON "task_repos" USING btree ("org_id","task_id");--> statement-breakpoint
ALTER TABLE "project_repos" ADD CONSTRAINT "project_repos_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_repos" ADD CONSTRAINT "project_repos_org_project_fk" FOREIGN KEY ("org_id","project_id") REFERENCES "public"."projects"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_repos" ADD CONSTRAINT "project_repos_org_installation_fk" FOREIGN KEY ("org_id","github_installation_id") REFERENCES "public"."github_installations"("org_id","id") ON DELETE SET NULL ("github_installation_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_repos" ADD CONSTRAINT "task_repos_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_repos" ADD CONSTRAINT "task_repos_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_repos" ADD CONSTRAINT "task_repos_org_project_repo_fk" FOREIGN KEY ("org_id","project_repo_id") REFERENCES "public"."project_repos"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sdlc_app') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE project_repos, task_repos TO sdlc_app';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "project_repos" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "project_repos" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "project_repos"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint
ALTER TABLE "task_repos" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "task_repos" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "task_repos"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint
-- Backfill. `projects` and `tasks` are FORCE ROW LEVEL SECURITY and migrations run with no tenant
-- setting, so without the bypass GUC the SELECTs below would see zero rows. The setting is
-- transaction-local and is switched back off as soon as the backfill is done.
SELECT set_config('app.rls_bypass', 'on', true);--> statement-breakpoint
INSERT INTO "project_repos" ("org_id", "project_id", "key", "owner", "repo", "default_branch", "github_installation_id", "is_primary", "position")
SELECT
  p."org_id",
  p."id",
  coalesce(nullif(trim(both '-' from lower(regexp_replace(p."repo", '[^a-zA-Z0-9]+', '-', 'g'))), ''), 'primary'),
  p."owner",
  p."repo",
  p."default_branch",
  p."github_installation_id",
  true,
  0
FROM "projects" p
WHERE NOT EXISTS (
  SELECT 1 FROM "project_repos" r WHERE r."project_id" = p."id" AND r."is_primary" AND r."removed_at" IS NULL
);--> statement-breakpoint
INSERT INTO "task_repos" ("org_id", "task_id", "project_repo_id", "branch_name", "pull_request_number", "pull_request_url", "merged_commit_sha")
SELECT
  t."org_id",
  t."id",
  r."id",
  t."branch_name",
  t."pull_request_number",
  t."pull_request_url",
  t."merged_commit_sha"
FROM "tasks" t
JOIN "project_repos" r
  ON r."project_id" = t."project_id" AND r."org_id" = t."org_id" AND r."is_primary" AND r."removed_at" IS NULL
WHERE (t."branch_name" IS NOT NULL OR t."pull_request_number" IS NOT NULL OR t."merged_commit_sha" IS NOT NULL)
  AND NOT EXISTS (
    SELECT 1 FROM "task_repos" tr WHERE tr."task_id" = t."id" AND tr."project_repo_id" = r."id"
  );--> statement-breakpoint
SELECT set_config('app.rls_bypass', 'off', true);
