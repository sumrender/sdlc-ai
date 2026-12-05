CREATE TYPE "public"."approval_status" AS ENUM('PENDING', 'APPROVED', 'REJECTED');--> statement-breakpoint
CREATE TYPE "public"."artifact_type" AS ENUM('LOG', 'PLAN', 'REPORT', 'TRACE', 'VIDEO', 'SCREENSHOT', 'DIFF');--> statement-breakpoint
CREATE TYPE "public"."deployment_status" AS ENUM('PENDING', 'BUILDING', 'LIVE', 'FAILED', 'TIMED_OUT');--> statement-breakpoint
CREATE TYPE "public"."human_review_decision" AS ENUM('ACCEPTED', 'REJECTED');--> statement-breakpoint
CREATE TYPE "public"."mcp_token_role" AS ENUM('read', 'write', 'admin');--> statement-breakpoint
CREATE TYPE "public"."org_member_role" AS ENUM('owner', 'admin', 'member');--> statement-breakpoint
CREATE TYPE "public"."preview_status" AS ENUM('STARTING', 'RUNNING', 'STOPPING', 'STOPPED', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."question_status" AS ENUM('PENDING', 'ANSWERED');--> statement-breakpoint
CREATE TYPE "public"."run_status" AS ENUM('QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."sandbox_status" AS ENUM('STARTING', 'ACTIVE', 'IDLE', 'STOPPING', 'STOPPED', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."task_status" AS ENUM('READY', 'RUNNING', 'PAUSED', 'WAITING', 'FAILED', 'COMPLETED');--> statement-breakpoint
CREATE TYPE "public"."verdict" AS ENUM('PASS', 'REJECT');--> statement-breakpoint
CREATE TABLE "agent_run_commands" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"agent_run_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"message" text,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acked_at" timestamp with time zone,
	"applied_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"stage_id" text NOT NULL,
	"stage_visit" integer DEFAULT 1 NOT NULL,
	"agent" text NOT NULL,
	"reviewer_id" text,
	"component_id" text,
	"status" "run_status" DEFAULT 'QUEUED' NOT NULL,
	"control_state" text DEFAULT 'RUNNING' NOT NULL,
	"paused_at" timestamp with time zone,
	"total_paused_ms" integer DEFAULT 0 NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"opencode_session_id" text,
	"model" text NOT NULL,
	"execution_ref" text,
	"sandbox_id" uuid,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"reasoning_tokens" integer DEFAULT 0 NOT NULL,
	"cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"proxy_input_tokens" integer DEFAULT 0 NOT NULL,
	"proxy_output_tokens" integer DEFAULT 0 NOT NULL,
	"proxy_reasoning_tokens" integer DEFAULT 0 NOT NULL,
	"proxy_cache_read_tokens" integer DEFAULT 0 NOT NULL,
	"proxy_cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" double precision,
	"pricing_tier" text,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"exit_code" integer,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"stage_id" text NOT NULL,
	"stage_visit" integer DEFAULT 1 NOT NULL,
	"status" "approval_status" DEFAULT 'PENDING' NOT NULL,
	"feedback" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "artifacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"stage_id" text NOT NULL,
	"agent_run_id" uuid,
	"test_run_id" uuid,
	"type" "artifact_type" NOT NULL,
	"name" text NOT NULL,
	"storage_key" text NOT NULL,
	"content_type" text DEFAULT 'application/octet-stream' NOT NULL,
	"size_bytes" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deployments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"stage_id" text NOT NULL,
	"stage_visit" integer DEFAULT 1 NOT NULL,
	"target_id" text NOT NULL,
	"component_id" text NOT NULL,
	"provider" text NOT NULL,
	"commit_sha" text NOT NULL,
	"provider_ref" text,
	"status" "deployment_status" DEFAULT 'PENDING' NOT NULL,
	"url" text,
	"error" text,
	"last_polled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ecs_task_definitions" (
	"shape_hash" text PRIMARY KEY NOT NULL,
	"family" text NOT NULL,
	"arn" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "github_installations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"installation_id" text NOT NULL,
	"account_login" text NOT NULL,
	"account_type" text NOT NULL,
	"account_avatar_url" text,
	"repository_selection" text DEFAULT 'selected' NOT NULL,
	"suspended_at" timestamp with time zone,
	"installed_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_installations_installation_id_unique" UNIQUE("installation_id")
);
--> statement-breakpoint
CREATE TABLE "mcp_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"token_prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"role" "mcp_token_role" DEFAULT 'write' NOT NULL,
	"project_ids" jsonb DEFAULT 'null'::jsonb,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "org_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"email" text,
	"role" "org_member_role" DEFAULT 'member' NOT NULL,
	"token_hash" text NOT NULL,
	"invited_by_user_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_invitations_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "org_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "org_member_role" DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "org_secrets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"ciphertext" text NOT NULL,
	"hint" text NOT NULL,
	"dek_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"is_personal" boolean DEFAULT false NOT NULL,
	"encrypted_dek" text NOT NULL,
	"dek_version" integer DEFAULT 1 NOT NULL,
	"efs_access_point_id" text,
	"max_concurrent_tasks" integer DEFAULT 4 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "project_secrets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"ciphertext" text NOT NULL,
	"hint" text NOT NULL,
	"dek_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"preview_slug" text NOT NULL,
	"name" text NOT NULL,
	"owner" text NOT NULL,
	"repo" text NOT NULL,
	"github_installation_id" uuid,
	"default_branch" text DEFAULT 'main' NOT NULL,
	"config" jsonb NOT NULL,
	"config_hash" text NOT NULL,
	"max_concurrent_tasks" integer DEFAULT 3 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_preview_slug_unique" UNIQUE("preview_slug")
);
--> statement-breakpoint
CREATE TABLE "questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"stage_id" text NOT NULL,
	"stage_visit" integer DEFAULT 1 NOT NULL,
	"agent_run_id" uuid NOT NULL,
	"text" text NOT NULL,
	"options" jsonb,
	"status" "question_status" DEFAULT 'PENDING' NOT NULL,
	"answer" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"stage_id" text NOT NULL,
	"stage_visit" integer DEFAULT 1 NOT NULL,
	"agent_run_id" uuid NOT NULL,
	"reviewer_id" text NOT NULL,
	"verdict" "verdict" NOT NULL,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"human_decision" "human_review_decision",
	"human_comment" text,
	"human_decided_at" timestamp with time zone,
	"human_edited" boolean DEFAULT false NOT NULL,
	"original_verdict" "verdict",
	"original_findings" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"active_org_id" uuid,
	"user_agent" text,
	"ip_address" text,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "task_previews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"status" "preview_status" DEFAULT 'STARTING' NOT NULL,
	"is_main" boolean DEFAULT false NOT NULL,
	"promoted_at" timestamp with time zone,
	"branch_name" text NOT NULL,
	"commit_sha" text,
	"execution_ref" text,
	"sandbox_id" uuid,
	"upstream_host" text,
	"upstream_port" integer,
	"target_port" integer NOT NULL,
	"expose_path" text DEFAULT '/' NOT NULL,
	"rewrite_host" boolean DEFAULT true NOT NULL,
	"ttl_minutes" integer DEFAULT 30 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"ready_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_previews_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "task_sandboxes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"status" "sandbox_status" DEFAULT 'STARTING' NOT NULL,
	"execution_ref" text,
	"config_hash" text NOT NULL,
	"workspace_head_sha" text,
	"setup_component_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"idle_timeout_sec" integer DEFAULT 1200 NOT NULL,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"stopped_at" timestamp with time zone,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"stage_id" text DEFAULT 'TODO' NOT NULL,
	"stage_kind" text DEFAULT 'TODO' NOT NULL,
	"stage_visit" integer DEFAULT 1 NOT NULL,
	"status" "task_status" DEFAULT 'READY' NOT NULL,
	"reject_counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"plan" text,
	"issue_number" integer,
	"issue_url" text,
	"branch_name" text,
	"pull_request_number" integer,
	"pull_request_url" text,
	"merged_commit_sha" text,
	"pending_feedback" text,
	"error" text,
	"config_hash" text,
	"config_snapshot" jsonb,
	"stage_entered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "test_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"stage_id" text NOT NULL,
	"stage_visit" integer DEFAULT 1 NOT NULL,
	"component_id" text,
	"command" text DEFAULT '' NOT NULL,
	"status" "run_status" DEFAULT 'QUEUED' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"execution_ref" text,
	"sandbox_id" uuid,
	"exit_code" integer,
	"passed" integer,
	"failed" integer,
	"skipped" integer,
	"duration_ms" integer,
	"output" text,
	"summary_markdown" text,
	"error" text,
	"coverage_checked" boolean DEFAULT false NOT NULL,
	"generated_spec_path" text,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"github_id" text NOT NULL,
	"github_login" text NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"verified_emails" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"avatar_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_github_id_unique" UNIQUE("github_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "agent_run_commands_run_seq_key" ON "agent_run_commands" USING btree ("agent_run_id","seq");--> statement-breakpoint
CREATE INDEX "agent_run_commands_run_status_idx" ON "agent_run_commands" USING btree ("agent_run_id","status");--> statement-breakpoint
CREATE INDEX "agent_run_commands_org_task_idx" ON "agent_run_commands" USING btree ("org_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_run_org_id_key" ON "agent_runs" USING btree ("org_id","id");--> statement-breakpoint
CREATE INDEX "agent_runs_org_task_stage_idx" ON "agent_runs" USING btree ("org_id","task_id","stage_id","stage_visit");--> statement-breakpoint
CREATE INDEX "agent_runs_task_stage_idx" ON "agent_runs" USING btree ("task_id","stage_id","stage_visit");--> statement-breakpoint
CREATE INDEX "approvals_org_task_idx" ON "approvals" USING btree ("org_id","task_id");--> statement-breakpoint
CREATE INDEX "approvals_task_id_idx" ON "approvals" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "artifacts_org_task_idx" ON "artifacts" USING btree ("org_id","task_id");--> statement-breakpoint
CREATE INDEX "artifacts_task_id_idx" ON "artifacts" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "deployments_org_task_idx" ON "deployments" USING btree ("org_id","task_id");--> statement-breakpoint
CREATE INDEX "deployments_task_id_idx" ON "deployments" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "events_org_task_created_idx" ON "events" USING btree ("org_id","task_id","created_at");--> statement-breakpoint
CREATE INDEX "events_task_created_idx" ON "events" USING btree ("task_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "github_installations_org_id_key" ON "github_installations" USING btree ("org_id","id");--> statement-breakpoint
CREATE INDEX "github_installations_org_idx" ON "github_installations" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "mcp_tokens_org_created_idx" ON "mcp_tokens" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "mcp_tokens_created_at_idx" ON "mcp_tokens" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "org_invitations_org_idx" ON "org_invitations" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "org_members_org_user_key" ON "org_members" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "org_members_user_idx" ON "org_members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "org_secrets_org_name_key" ON "org_secrets" USING btree ("org_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "project_secrets_project_name_key" ON "project_secrets" USING btree ("project_id","name");--> statement-breakpoint
CREATE INDEX "project_secrets_org_project_idx" ON "project_secrets" USING btree ("org_id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_org_id_key" ON "projects" USING btree ("org_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_org_slug_key" ON "projects" USING btree ("org_id","slug");--> statement-breakpoint
CREATE INDEX "projects_org_idx" ON "projects" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "questions_org_task_idx" ON "questions" USING btree ("org_id","task_id");--> statement-breakpoint
CREATE INDEX "questions_task_id_idx" ON "questions" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "reviews_org_task_idx" ON "reviews" USING btree ("org_id","task_id");--> statement-breakpoint
CREATE INDEX "reviews_task_id_idx" ON "reviews" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "task_previews_org_task_created_idx" ON "task_previews" USING btree ("org_id","task_id","created_at");--> statement-breakpoint
CREATE INDEX "task_previews_task_created_idx" ON "task_previews" USING btree ("task_id","created_at");--> statement-breakpoint
CREATE INDEX "task_previews_status_expires_idx" ON "task_previews" USING btree ("status","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "task_previews_project_main_key" ON "task_previews" USING btree ("project_id") WHERE "task_previews"."is_main" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "task_sandbox_org_id_key" ON "task_sandboxes" USING btree ("org_id","id");--> statement-breakpoint
CREATE INDEX "task_sandboxes_org_task_idx" ON "task_sandboxes" USING btree ("org_id","task_id");--> statement-breakpoint
CREATE INDEX "task_sandboxes_task_idx" ON "task_sandboxes" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "task_sandboxes_status_idx" ON "task_sandboxes" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "task_sandboxes_active_task_key" ON "task_sandboxes" USING btree ("task_id") WHERE "task_sandboxes"."status" in ('STARTING', 'ACTIVE', 'IDLE');--> statement-breakpoint
CREATE UNIQUE INDEX "task_org_id_key" ON "tasks" USING btree ("org_id","id");--> statement-breakpoint
CREATE INDEX "tasks_org_project_stage_idx" ON "tasks" USING btree ("org_id","project_id","stage_id");--> statement-breakpoint
CREATE INDEX "tasks_stage_kind_idx" ON "tasks" USING btree ("stage_kind");--> statement-breakpoint
CREATE INDEX "tasks_project_stage_idx" ON "tasks" USING btree ("project_id","stage_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_project_pull_request_number_key" ON "tasks" USING btree ("project_id","pull_request_number") WHERE "tasks"."pull_request_number" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_project_branch_name_key" ON "tasks" USING btree ("project_id","branch_name") WHERE "tasks"."branch_name" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "test_run_org_id_key" ON "test_runs" USING btree ("org_id","id");--> statement-breakpoint
CREATE INDEX "test_runs_org_task_stage_idx" ON "test_runs" USING btree ("org_id","task_id","stage_id","stage_visit");--> statement-breakpoint
CREATE INDEX "test_runs_task_stage_idx" ON "test_runs" USING btree ("task_id","stage_id","stage_visit");--> statement-breakpoint
ALTER TABLE "agent_run_commands" ADD CONSTRAINT "agent_run_commands_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_run_commands" ADD CONSTRAINT "agent_run_commands_org_run_fk" FOREIGN KEY ("org_id","agent_run_id") REFERENCES "public"."agent_runs"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_run_commands" ADD CONSTRAINT "agent_run_commands_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_org_sandbox_fk" FOREIGN KEY ("org_id","sandbox_id") REFERENCES "public"."task_sandboxes"("org_id","id") ON DELETE SET NULL ("sandbox_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_org_run_fk" FOREIGN KEY ("org_id","agent_run_id") REFERENCES "public"."agent_runs"("org_id","id") ON DELETE SET NULL ("agent_run_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_org_test_run_fk" FOREIGN KEY ("org_id","test_run_id") REFERENCES "public"."test_runs"("org_id","id") ON DELETE SET NULL ("test_run_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_installations" ADD CONSTRAINT "github_installations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_installations" ADD CONSTRAINT "github_installations_installed_by_user_id_users_id_fk" FOREIGN KEY ("installed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_invitations" ADD CONSTRAINT "org_invitations_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_invitations" ADD CONSTRAINT "org_invitations_invited_by_user_id_users_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_members" ADD CONSTRAINT "org_members_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_members" ADD CONSTRAINT "org_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_secrets" ADD CONSTRAINT "org_secrets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_secrets" ADD CONSTRAINT "project_secrets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_secrets" ADD CONSTRAINT "project_secrets_org_project_fk" FOREIGN KEY ("org_id","project_id") REFERENCES "public"."projects"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_org_installation_fk" FOREIGN KEY ("org_id","github_installation_id") REFERENCES "public"."github_installations"("org_id","id") ON DELETE SET NULL ("github_installation_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_org_run_fk" FOREIGN KEY ("org_id","agent_run_id") REFERENCES "public"."agent_runs"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_org_run_fk" FOREIGN KEY ("org_id","agent_run_id") REFERENCES "public"."agent_runs"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_active_org_id_organizations_id_fk" FOREIGN KEY ("active_org_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_previews" ADD CONSTRAINT "task_previews_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_previews" ADD CONSTRAINT "task_previews_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_previews" ADD CONSTRAINT "task_previews_org_project_fk" FOREIGN KEY ("org_id","project_id") REFERENCES "public"."projects"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_previews" ADD CONSTRAINT "task_previews_org_sandbox_fk" FOREIGN KEY ("org_id","sandbox_id") REFERENCES "public"."task_sandboxes"("org_id","id") ON DELETE SET NULL ("sandbox_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_sandboxes" ADD CONSTRAINT "task_sandboxes_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_sandboxes" ADD CONSTRAINT "task_sandboxes_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_sandboxes" ADD CONSTRAINT "task_sandboxes_org_project_fk" FOREIGN KEY ("org_id","project_id") REFERENCES "public"."projects"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_org_project_fk" FOREIGN KEY ("org_id","project_id") REFERENCES "public"."projects"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_runs" ADD CONSTRAINT "test_runs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_runs" ADD CONSTRAINT "test_runs_org_task_fk" FOREIGN KEY ("org_id","task_id") REFERENCES "public"."tasks"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_runs" ADD CONSTRAINT "test_runs_org_sandbox_fk" FOREIGN KEY ("org_id","sandbox_id") REFERENCES "public"."task_sandboxes"("org_id","id") ON DELETE SET NULL ("sandbox_id") ON UPDATE no action;