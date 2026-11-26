CREATE TYPE "public"."approval_status" AS ENUM('PENDING', 'APPROVED', 'REJECTED');--> statement-breakpoint
CREATE TYPE "public"."artifact_type" AS ENUM('LOG', 'PLAN', 'REPORT', 'TRACE', 'VIDEO', 'SCREENSHOT', 'DIFF');--> statement-breakpoint
CREATE TYPE "public"."deployment_status" AS ENUM('PENDING', 'BUILDING', 'LIVE', 'FAILED', 'TIMED_OUT');--> statement-breakpoint
CREATE TYPE "public"."human_review_decision" AS ENUM('ACCEPTED', 'REJECTED');--> statement-breakpoint
CREATE TYPE "public"."question_status" AS ENUM('PENDING', 'ANSWERED');--> statement-breakpoint
CREATE TYPE "public"."run_status" AS ENUM('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."task_status" AS ENUM('READY', 'RUNNING', 'WAITING', 'FAILED', 'COMPLETED');--> statement-breakpoint
CREATE TYPE "public"."verdict" AS ENUM('PASS', 'REJECT');--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"stage_id" text NOT NULL,
	"stage_visit" integer DEFAULT 1 NOT NULL,
	"agent" text NOT NULL,
	"reviewer_id" text,
	"component_id" text,
	"status" "run_status" DEFAULT 'QUEUED' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"opencode_session_id" text,
	"model" text NOT NULL,
	"execution_ref" text,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"exit_code" integer,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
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
	"task_id" uuid NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_secrets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"ciphertext" text NOT NULL,
	"hint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"owner" text NOT NULL,
	"repo" text NOT NULL,
	"default_branch" text DEFAULT 'main' NOT NULL,
	"config" jsonb NOT NULL,
	"config_hash" text NOT NULL,
	"max_concurrent_tasks" integer DEFAULT 3 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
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
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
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
	"task_id" uuid NOT NULL,
	"stage_id" text NOT NULL,
	"stage_visit" integer DEFAULT 1 NOT NULL,
	"component_id" text,
	"command" text DEFAULT '' NOT NULL,
	"status" "run_status" DEFAULT 'QUEUED' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"execution_ref" text,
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
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_agent_run_id_agent_runs_id_fk" FOREIGN KEY ("agent_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_test_run_id_test_runs_id_fk" FOREIGN KEY ("test_run_id") REFERENCES "public"."test_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deployments" ADD CONSTRAINT "deployments_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_secrets" ADD CONSTRAINT "project_secrets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_agent_run_id_agent_runs_id_fk" FOREIGN KEY ("agent_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_agent_run_id_agent_runs_id_fk" FOREIGN KEY ("agent_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_runs" ADD CONSTRAINT "test_runs_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_runs_task_stage_idx" ON "agent_runs" USING btree ("task_id","stage_id","stage_visit");--> statement-breakpoint
CREATE INDEX "approvals_task_id_idx" ON "approvals" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "artifacts_task_id_idx" ON "artifacts" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "deployments_task_id_idx" ON "deployments" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "events_task_created_idx" ON "events" USING btree ("task_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "project_secrets_project_name_key" ON "project_secrets" USING btree ("project_id","name");--> statement-breakpoint
CREATE INDEX "questions_task_id_idx" ON "questions" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "reviews_task_id_idx" ON "reviews" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "tasks_stage_kind_idx" ON "tasks" USING btree ("stage_kind");--> statement-breakpoint
CREATE INDEX "tasks_project_stage_idx" ON "tasks" USING btree ("project_id","stage_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_project_pull_request_number_key" ON "tasks" USING btree ("project_id","pull_request_number") WHERE "tasks"."pull_request_number" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_project_branch_name_key" ON "tasks" USING btree ("project_id","branch_name") WHERE "tasks"."branch_name" is not null;--> statement-breakpoint
CREATE INDEX "test_runs_task_stage_idx" ON "test_runs" USING btree ("task_id","stage_id","stage_visit");