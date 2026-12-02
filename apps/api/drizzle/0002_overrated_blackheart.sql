CREATE TYPE "public"."preview_status" AS ENUM('STARTING', 'RUNNING', 'STOPPING', 'STOPPED', 'FAILED');--> statement-breakpoint
CREATE TABLE "task_previews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"status" "preview_status" DEFAULT 'STARTING' NOT NULL,
	"branch_name" text NOT NULL,
	"commit_sha" text,
	"execution_ref" text,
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
ALTER TABLE "task_previews" ADD CONSTRAINT "task_previews_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_previews" ADD CONSTRAINT "task_previews_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_previews_task_created_idx" ON "task_previews" USING btree ("task_id","created_at");--> statement-breakpoint
CREATE INDEX "task_previews_status_expires_idx" ON "task_previews" USING btree ("status","expires_at");