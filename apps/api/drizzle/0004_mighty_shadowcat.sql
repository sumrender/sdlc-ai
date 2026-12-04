CREATE TYPE "public"."mcp_token_role" AS ENUM('read', 'write', 'admin');--> statement-breakpoint
CREATE TABLE "mcp_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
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
CREATE INDEX "mcp_tokens_created_at_idx" ON "mcp_tokens" USING btree ("created_at");