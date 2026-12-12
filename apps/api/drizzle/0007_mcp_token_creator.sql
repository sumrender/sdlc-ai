-- Record which member issued a static MCP token so that removing or demoting the member can revoke
-- it. Existing tokens keep a NULL creator. `mcp_tokens` already has FORCE ROW LEVEL SECURITY with the
-- `tenant_isolation` policy and `sdlc_app` grants (0001_tenant_rls); a new column needs no policy change.
ALTER TABLE "mcp_tokens" ADD COLUMN "created_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "mcp_tokens" ADD CONSTRAINT "mcp_tokens_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_tokens_org_creator_idx" ON "mcp_tokens" USING btree ("org_id","created_by_user_id");--> statement-breakpoint
CREATE INDEX "mcp_oauth_grants_org_user_idx" ON "mcp_oauth_grants" USING btree ("org_id","user_id");
