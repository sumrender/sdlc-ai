import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MCP_ROLE_METADATA, buildMcpClientSnippets } from "./mcp-snippets.js";

describe("buildMcpClientSnippets", () => {
  const url = "https://sdlc.example.com/mcp";

  it("builds OAuth snippets without credentials", () => {
    const s = buildMcpClientSnippets(url);
    assert.equal(s.oauthClaudeCli, `claude mcp add --transport http sdlc-ai "${url}"`);
    assert.deepEqual(JSON.parse(s.oauthClaudeJson), { mcpServers: { "sdlc-ai": { type: "http", url } } });
    assert.deepEqual(JSON.parse(s.oauthCursorJson), { mcpServers: { "sdlc-ai": { url } } });
    assert.deepEqual(JSON.parse(s.oauthOpencodeJson), { mcp: { "sdlc-ai": { type: "remote", url } } });
  });

  it("uses a placeholder token when none (or an empty one) is given", () => {
    for (const token of [undefined, null, ""]) {
      const s = buildMcpClientSnippets(url, token);
      assert.equal(
        s.claudeCli,
        `claude mcp add --transport http sdlc-ai "${url}" \\\n  --header "Authorization: Bearer <YOUR_MCP_TOKEN>"`,
      );
      assert.ok(s.genericCurl.includes(`-H "Authorization: Bearer <YOUR_MCP_TOKEN>" \\`));
    }
  });

  it("pre-fills a raw token into every Bearer snippet", () => {
    const s = buildMcpClientSnippets(url, "sdlc_mcp_abc");
    const auth = { Authorization: "Bearer sdlc_mcp_abc" };
    assert.deepEqual(JSON.parse(s.claudeJson), { mcpServers: { "sdlc-ai": { type: "http", url, headers: auth } } });
    assert.deepEqual(JSON.parse(s.cursorJson), { mcpServers: { "sdlc-ai": { url, headers: auth } } });
    assert.deepEqual(JSON.parse(s.opencodeJson), { mcp: { "sdlc-ai": { type: "remote", url, headers: auth } } });
    assert.ok(s.genericCurl.startsWith(`curl -sS -X POST "${url}" \\\n`));
    assert.ok(s.genericCurl.includes(`"method": "initialize"`));
  });
});

describe("MCP_ROLE_METADATA", () => {
  it("covers every role with label, summary and badge variant", () => {
    assert.deepEqual(
      Object.entries(MCP_ROLE_METADATA).map(([role, m]) => [role, m.label, m.badgeVariant]),
      [
        ["read", "Read", "secondary"],
        ["write", "Write", "info"],
        ["admin", "Admin", "warning"],
      ],
    );
    for (const m of Object.values(MCP_ROLE_METADATA)) assert.ok(m.summary.length > 0);
  });
});
