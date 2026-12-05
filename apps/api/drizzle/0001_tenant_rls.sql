DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sdlc_app') THEN
    CREATE ROLE sdlc_app NOLOGIN NOBYPASSRLS;
  END IF;
  EXECUTE format('GRANT sdlc_app TO %I', current_user);
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE 'Skipping sdlc_app role creation/grant due to insufficient_privilege';
END $$;--> statement-breakpoint

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sdlc_app') THEN
    EXECUTE 'GRANT USAGE ON SCHEMA public TO sdlc_app';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE org_secrets, github_installations, projects, project_secrets, tasks, agent_runs, agent_run_commands, test_runs, questions, reviews, approvals, deployments, artifacts, events, task_sandboxes, task_previews, mcp_tokens, org_members, org_invitations, ecs_task_definitions TO sdlc_app';
    EXECUTE 'GRANT SELECT ON TABLE users, organizations TO sdlc_app';
    EXECUTE 'REVOKE ALL ON TABLE sessions FROM sdlc_app';
  END IF;
END $$;--> statement-breakpoint

ALTER TABLE "organizations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organizations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "org_self_isolation" ON "organizations"
  USING (
    id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "org_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "org_members" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "org_members"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "org_invitations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "org_invitations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "org_invitations"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "github_installations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "github_installations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "github_installations"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "org_secrets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "org_secrets" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "org_secrets"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "projects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "projects" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "projects"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "project_secrets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "project_secrets" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "project_secrets"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "tasks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tasks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tasks"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "agent_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "agent_runs"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "agent_run_commands" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_run_commands" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "agent_run_commands"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "test_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "test_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "test_runs"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "questions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "questions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "questions"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "reviews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reviews" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "reviews"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "approvals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "approvals" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "approvals"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "deployments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "deployments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "deployments"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "artifacts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "artifacts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "artifacts"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "events"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "task_sandboxes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "task_sandboxes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "task_sandboxes"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "task_previews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "task_previews" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "task_previews"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );--> statement-breakpoint

ALTER TABLE "mcp_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "mcp_tokens" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "mcp_tokens"
  USING (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  )
  WITH CHECK (
    org_id = nullif(current_setting('app.current_org_id', true), '')::uuid
    OR (current_setting('app.rls_bypass', true) = 'on' AND current_user <> 'sdlc_app')
  );
