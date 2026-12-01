import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_RUNTIME_IMAGE, ProjectConfigV3Schema } from "@sdlc-ai/shared";
import { CloudflareDeployProvider } from "./cloudflare.js";
import { GitHubActionsDeployProvider } from "./github-actions.js";
import { renderBranchName } from "./github.js";
import { HttpHealthDeployProvider } from "./http-health.js";
import { RenderDeployProvider } from "./render.js";
import { inspectGitHubRepo, type InspectOctokitClient } from "./repo-inspector.js";

function createFakeInspectOctokit(
  defaultBranch: string,
  files: Record<string, string>,
  options?: { truncated?: boolean },
): InspectOctokitClient {
  const tree = Object.keys(files).map((p) => ({ path: p, type: "blob" }));
  return {
    rest: {
      repos: {
        async get() {
          return { data: { default_branch: defaultBranch } };
        },
        async getContent({ path }) {
          const content = files[path];
          if (content === undefined) {
            const err = new Error(`Not Found: ${path}`) as Error & { status: number };
            err.status = 404;
            throw err;
          }
          return {
            data: {
              type: "file",
              encoding: "base64",
              content: Buffer.from(content, "utf8").toString("base64"),
            },
          };
        },
      },
      git: {
        async getTree() {
          return {
            data: {
              truncated: options?.truncated ?? false,
              tree,
            },
          };
        },
      },
    },
  };
}

describe("inspectGitHubRepo", () => {
  it("detects pnpm workspace monorepo with dependsOn, Postgres sidecar, Playwright verify, and contextFiles", async () => {
    const octokit = createFakeInspectOctokit("main", {
      "pnpm-workspace.yaml": "packages:\n  - packages/*\n  - apps/*\n",
      "package.json": JSON.stringify({ name: "root-mono", private: true }),
      "packages/shared/package.json": JSON.stringify({
        name: "@acme/shared",
        scripts: { typecheck: "tsc --noEmit", test: "node --test" },
      }),
      "apps/api/package.json": JSON.stringify({
        name: "@acme/api",
        dependencies: { "@acme/shared": "workspace:*" },
        scripts: { typecheck: "tsc --noEmit", build: "tsc", test: "node --test" },
      }),
      "apps/web/package.json": JSON.stringify({
        name: "@acme/web",
        dependencies: { "@acme/shared": "workspace:*", react: "^19.0.0" },
        devDependencies: { "@playwright/test": "^1.50.0" },
        scripts: { typecheck: "tsc --noEmit", build: "vite build", "test:e2e": "playwright test" },
      }),
      "apps/web/playwright.config.ts": "export default {};",
      "docker-compose.yml": "services:\n  db:\n    image: postgres:16-alpine\n    environment:\n      POSTGRES_USER: app\n",
      "AGENTS.md": "# Agent rules",
    });

    const result = await inspectGitHubRepo(octokit, "acme", "mono");
    assert.equal(result.detectedPresetId, "node-monorepo");
    const cfg = ProjectConfigV3Schema.parse(result.suggestedConfig);

    assert.equal(cfg.runtime.image, DEFAULT_RUNTIME_IMAGE);
    assert.deepEqual(cfg.runtime.toolchains, { pnpm: "9.15.0" });
    assert.equal(cfg.runtime.sidecars.length, 1);
    assert.equal(cfg.runtime.sidecars[0]?.name, "postgres");
    assert.deepEqual(cfg.contextFiles, ["AGENTS.md"]);

    const apiComp = cfg.components.find((c) => c.id === "api");
    assert.ok(apiComp);
    assert.deepEqual(apiComp.dependsOn, ["shared"]);

    const webComp = cfg.components.find((c) => c.id === "web");
    assert.ok(webComp?.verify);
    assert.equal(webComp.verify.runner, "playwright");
    assert.ok(cfg.pipeline.some((s) => s.kind === "VERIFY_COMPONENT" && s.componentId === "web"));
  });

  it("detects Cloudflare Workers repo with wrangler configs and deployTargets", async () => {
    const octokit = createFakeInspectOctokit("main", {
      "pnpm-lock.yaml": "lockfileVersion: 9.0",
      "package.json": JSON.stringify({ name: "cf-app", devDependencies: { wrangler: "^3.0.0" } }),
      "backend/wrangler.jsonc": '// comment\n{\n  "name": "lala-api"\n}\n',
      "backend/tsconfig.json": "{}",
      "frontend/wrangler.jsonc": '{\n  "name": "lala-web"\n}\n',
      "frontend/package.json": JSON.stringify({ name: "lala-web", scripts: { build: "vite build" } }),
      "CLAUDE.md": "# Claude rules",
    });

    const result = await inspectGitHubRepo(octokit, "sumrender", "lala");
    assert.equal(result.detectedPresetId, "cloudflare-workers");
    const cfg = ProjectConfigV3Schema.parse(result.suggestedConfig);
    assert.equal(cfg.runtime.image, DEFAULT_RUNTIME_IMAGE);
    assert.deepEqual(cfg.runtime.toolchains, { pnpm: "9.15.0" });
    assert.equal(cfg.deployTargets.length, 2);
    assert.equal(cfg.deployTargets[0]?.provider, "cloudflare-worker");
    assert.ok(cfg.pipeline.some((s) => s.kind === "DEPLOY"));
  });

  it("detects .NET .csproj + Angular SPA and split FE+BE repos", async () => {
    const octokit = createFakeInspectOctokit("main", {
      "be/Backend.csproj": "<Project Sdk=\"Microsoft.NET.Sdk.Web\"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>",
      "be/Tests/Backend.Tests.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />",
      "fe/package.json": JSON.stringify({
        name: "meme-fe",
        dependencies: { "@angular/core": "^19.0.0" },
        scripts: { build: "ng build", "test:e2e": "playwright test" },
      }),
      "fe/playwright.config.ts": "export default {};",
    });

    const result = await inspectGitHubRepo(octokit, "sumrender", "meme");
    assert.equal(result.detectedPresetId, "dotnet-spa-postgres");
    const cfg = ProjectConfigV3Schema.parse(result.suggestedConfig);
    assert.equal(cfg.runtime.image, DEFAULT_RUNTIME_IMAGE);
    assert.deepEqual(cfg.runtime.toolchains, { dotnet: "9" });
    assert.deepEqual(cfg.runtime.requireBins, ["dotnet"]);
    assert.equal(cfg.components.length, 2);
    assert.ok(cfg.components.some((c) => c.verify?.runner === "playwright"));
  });

  it("returns a valid fallback ProjectConfigV3 with warnings on unfamiliar repos", async () => {
    const octokit = createFakeInspectOctokit(
      "develop",
      {
        "README.md": "# Unknown Rust or Go Repo",
        "main.go": "package main",
      },
      { truncated: true },
    );

    const result = await inspectGitHubRepo(octokit, "acme", "unknown-repo");
    assert.equal(result.detectedPresetId, null);
    assert.ok(result.warnings.length >= 2);
    const cfg = ProjectConfigV3Schema.parse(result.suggestedConfig);
    assert.equal(cfg.components[0]?.id, "app");
  });
});

describe("renderBranchName", () => {
  it("substitutes {{id}}, {{slug}}, {{issueNumber}} and cleans empty separators", () => {
    assert.equal(
      renderBranchName("task/{{id}}-{{slug}}", "12345678-aaaa-bbbb", "Add Dark Mode!"),
      "task/12345678-add-dark-mode",
    );
    assert.equal(
      renderBranchName("feat/{{issueNumber}}-{{id}}-{{slug}}", "abcdef12-0000", "Fix Bug", 99),
      "feat/99-abcdef12-fix-bug",
    );
    assert.equal(
      renderBranchName("feat/{{issueNumber}}-{{id}}-{{slug}}", "abcdef12-0000", "Fix Bug", null),
      "feat/abcdef12-fix-bug",
    );
  });
});

describe("DeployProviders", () => {
  it("HttpHealthDeployProvider enforces 2xx AND exact commitSha header/jsonPath match", async () => {
    const provider = new HttpHealthDeployProvider();
    const sha = "a1b2c3d4e5f6a1b2c3d4";

    const staleHeader = await provider.triggerOrPoll(
      {
        id: "web",
        name: "Web",
        componentId: "web",
        provider: "http-health",
        config: { healthUrl: "https://app.example/health", shaHeader: "x-git-sha" },
      },
      sha,
      {
        owner: "acme",
        repo: "app",
        secrets: {},
        fetch: async () => new Response("ok", { status: 200, headers: { "x-git-sha": "oldsha12345" } }),
      },
    );
    assert.equal(staleHeader.status, "BUILDING");
    assert.match(staleHeader.error ?? "", /Stale deploy/);

    const freshJson = await provider.triggerOrPoll(
      {
        id: "web",
        name: "Web",
        componentId: "web",
        provider: "http-health",
        config: { healthUrl: "https://app.example/health", shaJsonPath: "build.commitSha" },
      },
      sha,
      {
        owner: "acme",
        repo: "app",
        secrets: {},
        fetch: async () =>
          new Response(JSON.stringify({ ok: true, build: { commitSha: sha } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      },
    );
    assert.equal(freshJson.status, "LIVE");
  });

  it("GitHubActionsDeployProvider matches head_sha and workflowFile", async () => {
    const provider = new GitHubActionsDeployProvider();
    const sha = "deadbeef12345678";
    const res = await provider.triggerOrPoll(
      {
        id: "gha",
        name: "Deploy Workflow",
        componentId: "api",
        provider: "github-actions",
        config: { workflowFile: "deploy.yml" },
      },
      sha,
      {
        owner: "acme",
        repo: "app",
        secrets: { GITHUB_TOKEN: "ghp_test" },
        fetch: async () =>
          new Response(
            JSON.stringify({
              workflow_runs: [
                {
                  id: 777,
                  status: "completed",
                  conclusion: "success",
                  head_sha: sha,
                  html_url: "https://github.com/acme/app/actions/runs/777",
                  path: ".github/workflows/deploy.yml",
                },
              ],
            }),
            { status: 200 },
          ),
      },
    );
    assert.equal(res.status, "LIVE");
    assert.equal(res.providerRef, "777");
  });

  it("CloudflareDeployProvider and RenderDeployProvider match commitSha and map statuses", async () => {
    const cf = new CloudflareDeployProvider();
    const sha = "1234567890abcdef";
    const cfRes = await cf.triggerOrPoll(
      {
        id: "cf",
        name: "CF",
        componentId: "api",
        provider: "cloudflare-worker",
        config: {
          workerName: "my-worker",
          accountId: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
          apiToken: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
          url: "https://worker.example",
        },
      },
      sha,
      {
        owner: "acme",
        repo: "app",
        secrets: { CLOUDFLARE_ACCOUNT_ID: "acc-1", CLOUDFLARE_API_TOKEN: "tok-1" },
        fetch: async () =>
          new Response(
            JSON.stringify({
              result: [
                {
                  build_uuid: "b-1",
                  status: "stopped",
                  build_outcome: "success",
                  build_trigger_metadata: { commit_hash: sha },
                },
              ],
            }),
            { status: 200 },
          ),
      },
    );
    assert.equal(cfRes.status, "LIVE");
    assert.equal(cfRes.url, "https://worker.example");

    const render = new RenderDeployProvider();
    const renderRes = await render.triggerOrPoll(
      {
        id: "rnd",
        name: "Render",
        componentId: "api",
        provider: "render",
        config: { serviceId: "srv-1", url: "https://api.example" },
      },
      sha,
      {
        owner: "acme",
        repo: "app",
        secrets: { RENDER_API_KEY: "rnd_secret" },
        fetch: async () =>
          new Response(
            JSON.stringify([{ deploy: { id: "dep-1", status: "build_in_progress", commit: { id: sha } } }]),
            { status: 200 },
          ),
      },
    );
    assert.equal(renderRes.status, "BUILDING");
    assert.equal(renderRes.providerRef, "dep-1");
  });

  it("strips cyclic package dependencies in monorepo inspection instead of throwing a DAG cycle error", async () => {
    const octokit = createFakeInspectOctokit("main", {
      "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
      "package.json": JSON.stringify({ name: "cyclic-root" }),
      "packages/a/package.json": JSON.stringify({ name: "@acme/a", dependencies: { "@acme/b": "workspace:*" } }),
      "packages/b/package.json": JSON.stringify({ name: "@acme/b", devDependencies: { "@acme/a": "workspace:*" } }),
    });

    const result = await inspectGitHubRepo(octokit, "acme", "cyclic-mono");
    assert.equal(result.suggestedConfig.components.length, 2);
    assert.ok(result.warnings.some((w) => w.includes("cyclic component dependency")));
  });
});
