ALTER TABLE "task_previews" ADD COLUMN "is_main" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "task_previews" ADD COLUMN "promoted_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "task_previews_project_main_key" ON "task_previews" USING btree ("project_id") WHERE "task_previews"."is_main" = true;