ALTER TABLE "task_previews" ALTER COLUMN "task_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "task_previews_org_project_created_idx" ON "task_previews" USING btree ("org_id","project_id","created_at");
