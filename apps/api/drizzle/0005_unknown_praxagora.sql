CREATE TYPE "public"."sandbox_status" AS ENUM('STARTING', 'ACTIVE', 'IDLE', 'STOPPING', 'STOPPED', 'FAILED');--> statement-breakpoint
CREATE TABLE "task_sandboxes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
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
ALTER TABLE "agent_runs" ADD COLUMN "sandbox_id" uuid;--> statement-breakpoint
ALTER TABLE "task_previews" ADD COLUMN "sandbox_id" uuid;--> statement-breakpoint
ALTER TABLE "test_runs" ADD COLUMN "sandbox_id" uuid;--> statement-breakpoint
ALTER TABLE "task_sandboxes" ADD CONSTRAINT "task_sandboxes_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_sandboxes" ADD CONSTRAINT "task_sandboxes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_sandboxes_task_idx" ON "task_sandboxes" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "task_sandboxes_status_idx" ON "task_sandboxes" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "task_sandboxes_active_task_key" ON "task_sandboxes" USING btree ("task_id") WHERE "task_sandboxes"."status" in ('STARTING', 'ACTIVE', 'IDLE');--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_sandbox_id_task_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."task_sandboxes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_previews" ADD CONSTRAINT "task_previews_sandbox_id_task_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."task_sandboxes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_runs" ADD CONSTRAINT "test_runs_sandbox_id_task_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."task_sandboxes"("id") ON DELETE set null ON UPDATE no action;