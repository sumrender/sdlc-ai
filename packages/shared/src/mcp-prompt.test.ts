import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  LOCAL_DEPENDENCY_AUDIT_RULES,
  buildMcpProjectOnboardingPrompt,
  buildMcpSetupPrompt,
} from "./mcp-prompt.js";

describe("buildMcpSetupPrompt", () => {
  it("generates OAuth setup prompt with full SDLC-AI context, clients, tools, and local-dependency audit rules", () => {
    const prompt = buildMcpSetupPrompt({
      mcpUrl: "https://sdlc.example.com/mcp",
      authMode: "oauth",
    });

    assert.match(prompt, /https:\/\/sdlc\.example\.com\/mcp/);
    assert.match(prompt, /OAuth 2\.1 \+ PKCE/);
    assert.match(prompt, /\/\.well-known\/oauth-protected-resource/);
    assert.match(prompt, /claude mcp add --transport http sdlc-ai/);
    assert.match(prompt, /codex mcp add sdlc-ai --url/);
    assert.match(prompt, /\.cursor\/mcp\.json/);
    assert.match(prompt, /opencode\.json/);

    // Full SDLC-AI context & tools
    assert.match(prompt, /PLANNING/);
    assert.match(prompt, /DEVELOPMENT/);
    assert.match(prompt, /VERIFY_COMPONENT/);
    assert.match(prompt, /AGENT_REVIEW/);
    assert.match(prompt, /HUMAN_REVIEW/);
    assert.match(prompt, /run_ephemeral_e2e/);
    assert.match(prompt, /start_preview/);
    assert.match(prompt, /register_project/);
    assert.match(prompt, /get_project_config_schema/);
    assert.match(prompt, /browser-only/i);

    // Explicit local-dependency & database audit instructions
    assert.match(prompt, /docker-compose/i);
    assert.match(prompt, /\.env\.example/);
    assert.match(prompt, /prisma/i);
    assert.match(prompt, /drizzle/i);
    assert.match(prompt, /runtime\.sidecars/);
    assert.match(prompt, /PostgreSQL/);
    assert.match(prompt, /Redis/);
    assert.match(prompt, /verify\.prepare/);
    assert.match(prompt, /preview\.prepare/);
    assert.match(prompt, /pg_isready/);
    assert.match(prompt, /Pre-Registration Self-Check/);
  });

  it("supports static Bearer token mode with optional raw token and organization metadata", () => {
    const withToken = buildMcpSetupPrompt({
      mcpUrl: "https://sdlc.example.com/mcp",
      authMode: "bearer",
      bearerToken: "sdlc_mcp_secret_123",
      org: { name: "Acme Engineering", slug: "acme-eng" },
    });

    assert.match(withToken, /Static Bearer Token/);
    assert.match(withToken, /Bearer sdlc_mcp_secret_123/);
    assert.match(withToken, /Acme Engineering/);
    assert.match(withToken, /acme-eng/);

    const withoutToken = buildMcpSetupPrompt({
      mcpUrl: "https://sdlc.example.com/mcp",
      authMode: "bearer",
    });

    assert.match(withoutToken, /Bearer <YOUR_MCP_TOKEN>/);
  });
});

describe("buildMcpProjectOnboardingPrompt", () => {
  it("renders repo-specific or generic onboarding prompts incorporating every audit rule", () => {
    assert.ok(LOCAL_DEPENDENCY_AUDIT_RULES.length >= 6);

    const scoped = buildMcpProjectOnboardingPrompt({
      owner: "acme",
      repo: "payments-app",
      defaultBranch: "develop",
    });
    assert.match(scoped, /acme\/payments-app/);
    assert.match(scoped, /default branch: `develop`/);
    assert.match(scoped, /get_project_config_schema/);
    assert.match(scoped, /runtime\.sidecars/);

    const generic = buildMcpProjectOnboardingPrompt();
    assert.match(generic, /inspect the current repository/i);
    assert.match(generic, /default branch `main`/);
    assert.match(generic, /docker-compose/i);
  });
});
