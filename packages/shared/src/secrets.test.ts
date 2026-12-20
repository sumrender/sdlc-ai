import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractSecretRefs,
  redactSecrets,
  resolveEnvTemplate,
  resolveSecretRefs,
  resolveSecretRefsOrThrow,
} from "./secrets.js";

const lookup = (values: Record<string, string | undefined>) => (name: string) => values[name];

describe("v3 secret template resolution and redaction", () => {
  it("resolves template strings via resolveEnvTemplate", () => {
    const out = resolveEnvTemplate(
      "postgres://user:${{ secrets.DB_PASS }}@127.0.0.1:5432/${{ secrets.DB_NAME }}",
      { DB_PASS: "s3cr3t", DB_NAME: "app" },
    );
    assert.equal(out, "postgres://user:s3cr3t@127.0.0.1:5432/app");
  });

  it("throws on missing secret in resolveEnvTemplate unless throwOnMissing is false", () => {
    assert.throws(
      () => resolveEnvTemplate("token=${{ secrets.MISSING_KEY }}", {}),
      /Missing required secrets: MISSING_KEY/,
    );
    assert.equal(
      resolveEnvTemplate("token=${{ secrets.MISSING_KEY }}", {}, { throwOnMissing: false }),
      "token=${{ secrets.MISSING_KEY }}",
    );
  });

  it("resolves env records with literals + secret templates", () => {
    const { resolved, missing, secrets } = resolveSecretRefs(
      { LIT: "x", TOKEN: "Bearer ${{ secrets.API_TOKEN }}" },
      lookup({ API_TOKEN: "tok_123" }),
    );
    assert.deepEqual(resolved, { LIT: "x", TOKEN: "Bearer tok_123" });
    assert.deepEqual(missing, []);
    assert.deepEqual(secrets, ["tok_123"]);
  });

  it("lists every missing secret name in resolveSecretRefs & resolveSecretRefsOrThrow", () => {
    const { resolved, missing } = resolveSecretRefs(
      { A: "${{ secrets.MISS_A }}", B: "${{ secrets.MISS_B }}", C: "literal" },
      lookup({}),
    );
    assert.deepEqual(resolved, { C: "literal" });
    assert.deepEqual(missing, ["MISS_A", "MISS_B"]);
    assert.throws(
      () => resolveSecretRefsOrThrow({ A: "${{ secrets.MISS_A }}" }, lookup({})),
      /Missing required secrets: MISS_A/,
    );
  });

  it("redacts resolved values longest-first, regex chars, substrings of <REDACTED>, URL-encoded, and base64/Basic auth", () => {
    assert.equal(
      redactSecrets("a s3cr3t and s3cr3t-long here", ["s3cr3t", "s3cr3t-long"]),
      "a <REDACTED> and <REDACTED> here",
    );
    // Regex metacharacters & empty string ignored
    assert.equal(
      redactSecrets("token=a+b*(c)?[1]$ and ok", ["", "a+b*(c)?[1]$"]),
      "token=<REDACTED> and ok",
    );
    // Substring of <REDACTED> must not corrupt already-redacted placeholders
    assert.equal(
      redactSecrets("secret=my-secret RED", ["my-secret", "RED", "ED"]),
      "secret=<REDACTED> <REDACTED>",
    );
    // URL-encoded and Basic-Auth base64 encodings
    const raw = "p@ss/w:rd!";
    const encoded = encodeURIComponent(raw);
    const basicToken = Buffer.from(`x-access-token:${raw}`).toString("base64");
    const b64 = Buffer.from(raw).toString("base64");
    assert.equal(
      redactSecrets(`url=https://user:${encoded}@host auth=Basic ${basicToken} raw64=${b64}`, [raw]),
      "url=https://user:<REDACTED>@host auth=Basic <REDACTED> raw64=<REDACTED>",
    );
    assert.equal(redactSecrets("nothing to hide", []), "nothing to hide");
  });

  it("extracts bare and templated apiKeySecret values from agent.mcpServers", () => {
    const refs = extractSecretRefs({
      agent: {
        providers: {
          openai: { apiKeySecret: "OPENAI_API_KEY" },
          anthropic: { apiKeySecret: "${{ secrets.ANTHROPIC_API_KEY }}" },
        },
        mcpServers: [
          {
            id: "linear",
            type: "remote",
            url: "https://mcp.linear.app/sse",
            apiKeySecret: "LINEAR_MCP_TOKEN",
          },
          {
            id: "github",
            type: "remote",
            url: "https://mcp.github.example/sse",
            apiKeySecret: "${{ secrets.GITHUB_MCP_TOKEN }}",
            headers: {
              "X-Custom": "Bearer ${{ secrets.MCP_HEADER_SECRET }}",
            },
          },
          {
            id: "local-tool",
            type: "local",
            command: ["npx", "tool"],
            env: {
              LOCAL_KEY: "${{ secrets.LOCAL_MCP_KEY }}",
            },
          },
        ],
      },
    });
    assert.deepEqual(
      [...refs].sort(),
      [
        "ANTHROPIC_API_KEY",
        "GITHUB_MCP_TOKEN",
        "LINEAR_MCP_TOKEN",
        "LOCAL_MCP_KEY",
        "MCP_HEADER_SECRET",
        "OPENAI_API_KEY",
      ],
    );
  });
});
