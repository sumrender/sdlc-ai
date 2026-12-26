import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSiteSnippets } from "./site-snippets";

const MCP_URL = "https://self-hosted.example.com/mcp";

test("every snippet that names a server uses the given MCP URL", () => {
  const { opencodeAuthCli, ...withUrl } = buildSiteSnippets(MCP_URL);
  for (const [name, snippet] of Object.entries(withUrl)) {
    assert.ok(snippet.includes(`"${MCP_URL}"`), `${name} should contain the quoted MCP URL`);
  }
  assert.equal(opencodeAuthCli, "opencode mcp auth sdlc-ai");
});

test("Codex snippets match the CLI and config.toml formats", () => {
  const snippets = buildSiteSnippets(MCP_URL);
  assert.equal(snippets.codexCli, `codex mcp add sdlc-ai --url "${MCP_URL}"`);
  assert.equal(snippets.codexToml, `[mcp_servers.sdlc-ai]\nurl = "${MCP_URL}"`);
});

test("JSON snippets parse and carry no credentials, since the site advertises OAuth only", () => {
  const { claudeJson, grokJson, genericJson, opencodeJson } = buildSiteSnippets(MCP_URL);
  for (const json of [claudeJson, grokJson, genericJson, opencodeJson]) {
    assert.doesNotThrow(() => JSON.parse(json));
    assert.doesNotMatch(json, /authorization|bearer/i);
  }
});
