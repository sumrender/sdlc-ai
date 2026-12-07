import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  DEFAULT_RUNTIME_IMAGE,
  OrgSlugSchema,
  ProjectConfigV3Schema,
  ProjectSlugSchema,
  RESERVED_ORG_SLUGS,
  RequiredBinSchema,
  ToolchainNameSchema,
  ToolchainVersionSchema,
  extractSecretRefs,
  hashProjectConfig,
  matchesCheckFilter,
  matchesCheckPattern,
  slugifyOrg,
  slugifyProject,
  type ProjectConfigV3,
} from "./config.js";
import { CONFIG_REFERENCE_EXAMPLE, buildConfigGeneratorPrompt } from "./config-prompt.js";
import {
  API_PATHS,
  AvailableModelsResponseSchema,
  CreateProjectSchema,
  McpServerTestResultSchema,
  UpdateProjectSchema,
  UpdateProjectSettingsSchema,
} from "./api.js";

function minimalConfig(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    version: 3 as const,
    components: [
      {
        id: "app",
        name: "App",
        dir: ".",
        paths: ["src/**"],
        checks: [{ name: "typecheck", command: "pnpm typecheck" }],
      },
    ],
    pipeline: [
      { id: "planning", name: "Planning", kind: "PLANNING" as const },
      { id: "development", name: "Development", kind: "DEVELOPMENT" as const },
      { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" as const },
    ],
    ...overrides,
  };
}

describe("ProjectSlugSchema & slugifyProject", () => {
  it("normalizes arbitrary names and avoids the reserved 'new' route segment", () => {
    assert.equal(slugifyProject("My App Studio!"), "my-app-studio");
    assert.equal(slugifyProject("SDLC_AI"), "sdlc-ai");
    assert.equal(slugifyProject("New"), "project-new");
    assert.equal(slugifyProject("___"), "project");
  });

  it("rejects reserved 'new' and non-kebab slugs", () => {
    assert.equal(ProjectSlugSchema.safeParse("new").success, false);
    assert.equal(ProjectSlugSchema.safeParse("Upper").success, false);
    assert.equal(ProjectSlugSchema.safeParse("my-project-1").success, true);
  });
});

describe("OrgSlugSchema & slugifyOrg", () => {
  it("normalizes arbitrary org names into valid non-reserved 2-48 char kebab-case slugs", () => {
    assert.equal(slugifyOrg("Acme Corp!"), "acme-corp");
    assert.equal(slugifyOrg("___"), "org");
    assert.equal(slugifyOrg("A"), "org-a");
    assert.equal(slugifyOrg("1"), "org-1");
    assert.equal(slugifyOrg("a".repeat(60)), "a".repeat(48));
    assert.equal(slugifyOrg(`${"a".repeat(47)}-b`), "a".repeat(47));

    for (const reserved of RESERVED_ORG_SLUGS) {
      const slug = slugifyOrg(reserved);
      assert.notEqual(slug, reserved);
      assert.equal(OrgSlugSchema.safeParse(slug).success, true);
    }
  });

  it("enforces length bounds, kebab-case format, and reserved org slugs", () => {
    assert.equal(OrgSlugSchema.safeParse("a").success, false);
    assert.equal(OrgSlugSchema.safeParse("a".repeat(49)).success, false);
    assert.equal(OrgSlugSchema.safeParse("a".repeat(48)).success, true);
    assert.equal(OrgSlugSchema.safeParse("ab").success, true);
    assert.equal(OrgSlugSchema.safeParse("Acme").success, false);
    assert.equal(OrgSlugSchema.safeParse("-acme").success, false);
    assert.equal(OrgSlugSchema.safeParse("acme-").success, false);

    for (const reserved of RESERVED_ORG_SLUGS) {
      assert.equal(OrgSlugSchema.safeParse(reserved).success, false);
    }
  });
});

describe("CONFIG_REFERENCE_EXAMPLE & buildConfigGeneratorPrompt", () => {
  it("validates CONFIG_REFERENCE_EXAMPLE without pg_isready and generates a repo-aware agent prompt", () => {
    const parsed = ProjectConfigV3Schema.safeParse(CONFIG_REFERENCE_EXAMPLE);
    assert.equal(parsed.success, true);
    for (const sidecar of CONFIG_REFERENCE_EXAMPLE.runtime.sidecars) {
      assert.equal(sidecar.readyCmd?.includes("pg_isready") ?? false, false);
    }

    const prompt = buildConfigGeneratorPrompt({
      owner: "acme",
      repo: "widget",
      defaultBranch: "main",
    });
    assert.match(prompt, /acme\/widget/);
    assert.match(prompt, /default branch: `main`/);
    assert.match(prompt, /ProjectConfigV3/);
    assert.match(prompt, /pg_isready/);
    assert.match(prompt, /docker-compose/i);
    assert.match(prompt, /runtime\.sidecars/);
    assert.match(prompt, /verify\.prepare/);
    assert.match(prompt, /PostgreSQL/);
    const match = prompt.match(/```json\n([\s\S]+?)\n```/);
    assert.ok(match?.[1], "prompt should embed valid JSON reference block");
    assert.equal(ProjectConfigV3Schema.safeParse(JSON.parse(match[1])).success, true);
  });
});

describe("Generic ProjectConfigV3 architecture shapes", () => {
  it("validates single-service, SPA + Playwright, polyglot + Postgres sidecar, monorepo DAG, and COMMAND_GATE shapes", () => {
    const shapes: Record<string, unknown> = {
      "fullstack-polyglot-postgres": {
        version: 3,
        runtime: {
          image: DEFAULT_RUNTIME_IMAGE,
          toolchains: { dotnet: "8" },
          requireBins: ["dotnet", "node", "npm"],
          sidecars: [
            {
              name: "postgres",
              image: "postgres:15-alpine",
              ports: [5432],
              env: { POSTGRES_USER: "postgres", POSTGRES_PASSWORD: "dev", POSTGRES_DB: "app" },
            },
          ],
        },
        scope: { globalPaths: [], ignorePaths: ["**/*.md", "docs/**"] },
        components: [
          {
            id: "backend",
            name: "Backend API",
            dir: "be",
            paths: ["be/**"],
            setup: [{ name: "restore", command: "dotnet restore", cwd: "be" }],
            checks: [{ name: "build", command: "dotnet build --no-restore", cwd: "be" }],
            unitTests: [{ name: "test", command: "dotnet test --no-build", cwd: "be" }],
            envFiles: [{ path: "be/appsettings.Development.json", content: "{}" }],
          },
          {
            id: "frontend",
            name: "SPA Frontend",
            dir: "fe",
            paths: ["fe/**"],
            dependsOn: ["backend"],
            setup: [{ name: "npm-ci", command: "npm ci", cwd: "fe" }],
            checks: [{ name: "build", command: "npm run build", cwd: "fe" }],
            verify: {
              runner: "playwright",
              includeDependencySetup: false,
              processes: [
                { name: "be", command: "dotnet run --no-build", cwd: "be", readyUrl: "http://127.0.0.1:5000/health" },
                { name: "fe", command: "npx ng serve --port 4200", cwd: "fe", readyUrl: "http://127.0.0.1:4200" },
              ],
              tests: [{ name: "playwright", command: "npx playwright test", cwd: "fe" }],
            },
          },
        ],
        reviewers: [
          { id: "frontend", name: "Frontend", preset: "frontend", checklist: ["Check components"], appliesTo: ["frontend"] },
          { id: "backend", name: "Backend", preset: "backend", checklist: ["Check migrations"], appliesTo: ["backend"] },
        ],
        pipeline: [
          { id: "planning", name: "Planning", kind: "PLANNING" },
          { id: "development", name: "Development", kind: "DEVELOPMENT" },
          { id: "verify-fe", name: "E2E", kind: "VERIFY_COMPONENT", componentId: "frontend" },
          { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "backend"] },
          { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
        ],
      },
      "multi-worker-deploy": {
        version: 3,
        runtime: { globalSetup: [{ name: "install", command: "npm ci" }] },
        components: [
          {
            id: "backend",
            name: "API Worker",
            dir: "backend",
            paths: ["backend/**"],
            checks: [{ name: "tsc", command: "npm run lint" }],
            unitTests: [{ name: "test-be", command: "npm run test:be" }],
          },
          {
            id: "public-api",
            name: "Public API Worker",
            dir: "public-api",
            paths: ["public-api/**"],
            checks: [{ name: "tsc", command: "npm run lint" }],
          },
          {
            id: "frontend",
            name: "Frontend Worker",
            dir: "frontend",
            paths: ["frontend/**"],
            dependsOn: ["backend", "public-api"],
            checks: [{ name: "build", command: "npm run build" }],
            unitTests: [{ name: "test-fe", command: "npm run test:fe" }],
          },
        ],
        deployTargets: [
          { id: "cf-fe", name: "Frontend Worker", componentId: "frontend", provider: "cloudflare-worker", config: { workerName: "app-fe" } },
          { id: "cf-be", name: "API Worker", componentId: "backend", provider: "cloudflare-worker", config: { workerName: "app-api" } },
        ],
        pipeline: [
          { id: "planning", name: "Planning", kind: "PLANNING" },
          { id: "development", name: "Development", kind: "DEVELOPMENT" },
          { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
          { id: "deploy", name: "Deploy", kind: "DEPLOY", deployTargetIds: ["cf-fe", "cf-be"] },
        ],
      },
      "single-node-service": {
        version: 3,
        components: [
          {
            id: "app",
            name: "Service",
            dir: ".",
            paths: ["src/**"],
            setup: [{ name: "install", command: "pnpm install" }],
            checks: [{ name: "typecheck", command: "pnpm typecheck" }],
            unitTests: [{ name: "test", command: "pnpm test" }],
          },
        ],
        reviewers: [
          { id: "quality", name: "Code Quality Reviewer", preset: "general", checklist: ["Strict typing & modularity"] },
        ],
        pipeline: [
          { id: "planning", name: "Planning", kind: "PLANNING" },
          { id: "development", name: "Development", kind: "DEVELOPMENT" },
          { id: "review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["quality"] },
          { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
        ],
      },
      "monorepo-command-gate": {
        version: 3,
        components: [
          {
            id: "shared",
            name: "Shared",
            dir: "packages/shared",
            paths: ["packages/shared/**"],
            checks: [{ name: "typecheck", command: "pnpm --filter shared typecheck" }],
          },
          {
            id: "cli",
            name: "CLI",
            dir: "packages/cli",
            paths: ["packages/cli/**"],
            dependsOn: ["shared"],
            checks: [{ name: "typecheck", command: "pnpm --filter cli typecheck" }],
          },
          {
            id: "ui",
            name: "UI",
            dir: "packages/ui",
            paths: ["packages/ui/**"],
            dependsOn: ["shared", "cli"],
            checks: [{ name: "build", command: "pnpm --filter ui build" }],
            verify: {
              runner: "playwright",
              processes: [{ name: "web", command: "pnpm start", readyUrl: "http://127.0.0.1:3000" }],
              tests: [{ name: "e2e", command: "pnpm test:e2e" }],
            },
          },
        ],
        pipeline: [
          { id: "planning", name: "Planning", kind: "PLANNING" },
          { id: "development", name: "Development", kind: "DEVELOPMENT" },
          { id: "verify-ui", name: "Verify UI", kind: "VERIFY_COMPONENT", componentId: "ui" },
          { id: "gate", name: "Workspace Checks", kind: "COMMAND_GATE", commands: [{ name: "typecheck", command: "pnpm -r typecheck" }] },
          { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
        ],
      },
    };

    for (const [name, raw] of Object.entries(shapes)) {
      const parsed = ProjectConfigV3Schema.safeParse(raw);
      assert.equal(parsed.success, true, `Shape ${name} failed: ${!parsed.success ? parsed.error.message : ""}`);
    }
  });
});

describe("ProjectConfigV3Schema validation rules", () => {
  it("rejects component dependency cycles and unknown dependsOn refs", () => {
    const cycleRes = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        components: [
          { id: "a", name: "A", dependsOn: ["b"] },
          { id: "b", name: "B", dependsOn: ["a"] },
        ],
      }),
    );
    assert.equal(cycleRes.success, false);
    assert.match(cycleRes.error!.message, /cycle/i);

    const selfRes = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        components: [{ id: "a", name: "A", dependsOn: ["a"] }],
      }),
    );
    assert.equal(selfRes.success, false);

    const unknownDepRes = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        components: [{ id: "a", name: "A", dependsOn: ["missing"] }],
      }),
    );
    assert.equal(unknownDepRes.success, false);
  });

  it("rejects invalid stage IDs, duplicate stage IDs, and broken stage refs", () => {
    const reserved = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        pipeline: [
          { id: "todo", name: "Todo", kind: "DEVELOPMENT" },
          { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
        ],
      }),
    );
    assert.equal(reserved.success, false);

    const verifyMissingComp = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        pipeline: [
          { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
          { id: "ver", name: "Verify", kind: "VERIFY_COMPONENT", componentId: "app" },
        ],
      }),
    );
    assert.equal(verifyMissingComp.success, false);
    assert.match(verifyMissingComp.error!.message, /no verify config/i);

    const badReviewer = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        pipeline: [
          { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
          { id: "rev", name: "Review", kind: "AGENT_REVIEW", reviewerIds: ["ghost"] },
        ],
      }),
    );
    assert.equal(badReviewer.success, false);

    const badDeployTarget = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        pipeline: [
          { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
          { id: "dep", name: "Deploy", kind: "DEPLOY", deployTargetIds: ["nope"] },
        ],
      }),
    );
    assert.equal(badDeployTarget.success, false);
  });

  it("enforces DEVELOPMENT ordering relative to HUMAN_REVIEW and reject-to-dev stages", () => {
    const humanBeforeDev = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        pipeline: [
          { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
          { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
        ],
      }),
    );
    assert.equal(humanBeforeDev.success, false);

    const commandGateRejectWithoutDev = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        pipeline: [
          {
            id: "gate",
            name: "Gate",
            kind: "COMMAND_GATE",
            commands: [{ name: "check", command: "pnpm test" }],
            onFailure: "reject_to_dev",
          },
        ],
      }),
    );
    assert.equal(commandGateRejectWithoutDev.success, false);

    const commandGateFailWithoutDev = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        pipeline: [
          {
            id: "gate",
            name: "Gate",
            kind: "COMMAND_GATE",
            commands: [{ name: "check", command: "pnpm test" }],
            onFailure: "fail",
          },
        ],
      }),
    );
    assert.equal(commandGateFailWithoutDev.success, true);

    const commandGateRejectAfterDev = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        pipeline: [
          {
            id: "gate",
            name: "Gate",
            kind: "COMMAND_GATE",
            commands: [{ name: "check", command: "pnpm test" }],
            onFailure: "reject_to_dev",
          },
          { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
        ],
      }),
    );
    assert.equal(commandGateRejectAfterDev.success, false);

    const verifyBeforeDev = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        components: [
          {
            id: "app",
            name: "App",
            verify: { tests: [{ name: "test", command: "pnpm test:e2e" }] },
          },
        ],
        pipeline: [
          { id: "ver", name: "Verify", kind: "VERIFY_COMPONENT", componentId: "app", onFailure: "reject_to_dev" },
          { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
        ],
      }),
    );
    assert.equal(verifyBeforeDev.success, false);

    const verifyFailWithoutDev = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        components: [
          {
            id: "app",
            name: "App",
            verify: { tests: [{ name: "test", command: "pnpm test:e2e" }] },
          },
        ],
        pipeline: [
          { id: "plan", name: "Plan", kind: "PLANNING", requireApproval: false },
          { id: "ver", name: "Verify", kind: "VERIFY_COMPONENT", componentId: "app", onFailure: "fail", maxRejectLoops: 0 },
        ],
      }),
    );
    assert.equal(verifyFailWithoutDev.success, true);

    const agentReviewMissingHuman = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        reviewers: [{ id: "sec", name: "Sec", checklist: ["check"] }],
        pipeline: [
          { id: "dev", name: "Dev", kind: "DEVELOPMENT" },
          { id: "rev", name: "Review", kind: "AGENT_REVIEW", reviewerIds: ["sec"], onReject: "human_review" },
        ],
      }),
    );
    assert.equal(agentReviewMissingHuman.success, false);

    const agentReviewRejectWithoutDev = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        reviewers: [{ id: "sec", name: "Sec", checklist: ["check"] }],
        pipeline: [
          { id: "rev", name: "Review", kind: "AGENT_REVIEW", reviewerIds: ["sec"], onReject: "reject_to_dev" },
        ],
      }),
    );
    assert.equal(agentReviewRejectWithoutDev.success, false);
  });

  it("enforces unique branchTemplate tokens and valid git branch characters", () => {
    for (const badTemplate of ["feature/static", "task/{{slug}}", "task/{{id}} with spaces", "task/../{{id}}"]) {
      const res = ProjectConfigV3Schema.safeParse(
        minimalConfig({
          vcs: { branchTemplate: badTemplate },
        }),
      );
      assert.equal(res.success, false, `Expected branchTemplate "${badTemplate}" to be rejected`);
    }
  });

  it("rejects unsafe envFiles paths (absolute, traversal, .opencode, .git, backslash variants)", () => {
    for (const badPath of [
      "/etc/passwd",
      "../secret.env",
      "..\\secret.env",
      "apps/api/../../.env",
      "apps\\api\\..\\..\\.env",
      ".opencode/settings.json",
      ".OPENCODE\\auth.json",
      "./.opencode/auth.json",
      ".git/config",
      ".GIT/hooks/pre-commit",
      "apps/api/",
    ]) {
      const res = ProjectConfigV3Schema.safeParse(
        minimalConfig({
          components: [{ id: "app", name: "App", envFiles: [{ path: badPath, content: "X=1" }] }],
        }),
      );
      assert.equal(res.success, false, `Expected envFiles path "${badPath}" to be rejected`);
    }
  });

  it("requires non-blank readyUrl (http/https) or readyCmd on verify processes", () => {
    const missingBoth = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        components: [
          {
            id: "app",
            name: "App",
            verify: {
              processes: [{ name: "web", command: "pnpm dev" }],
              tests: [{ name: "test", command: "pnpm test:e2e" }],
            },
          },
        ],
      }),
    );
    assert.equal(missingBoth.success, false);

    const blankReadyCmd = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        components: [
          {
            id: "app",
            name: "App",
            verify: {
              processes: [{ name: "web", command: "pnpm dev", readyCmd: "   " }],
              tests: [{ name: "test", command: "pnpm test:e2e" }],
            },
          },
        ],
      }),
    );
    assert.equal(blankReadyCmd.success, false);

    const nonHttpUrl = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        components: [
          {
            id: "app",
            name: "App",
            verify: {
              processes: [{ name: "web", command: "pnpm dev", readyUrl: "ftp://127.0.0.1:4173" }],
              tests: [{ name: "test", command: "pnpm test:e2e" }],
            },
          },
        ],
      }),
    );
    assert.equal(nonHttpUrl.success, false);
  });

  it("validates verify.includeDependencySetup defaults and verify.setupComponents references", () => {
    const defaultCfg = ProjectConfigV3Schema.parse(
      minimalConfig({
        components: [
          { id: "be", name: "Backend" },
          {
            id: "fe",
            name: "Frontend",
            dependsOn: ["be"],
            verify: { tests: [{ name: "e2e", command: "pnpm test:e2e" }] },
          },
        ],
      }),
    );
    assert.equal(defaultCfg.components[1]?.verify?.includeDependencySetup, true);
    assert.equal(defaultCfg.components[1]?.verify?.setupComponents, undefined);

    const explicitCfg = ProjectConfigV3Schema.parse(
      minimalConfig({
        components: [
          { id: "shared", name: "Shared" },
          { id: "be", name: "Backend", dependsOn: ["shared"] },
          {
            id: "fe",
            name: "Frontend",
            dependsOn: ["be"],
            verify: {
              includeDependencySetup: false,
              setupComponents: ["shared"],
              tests: [{ name: "e2e", command: "pnpm test:e2e" }],
            },
          },
        ],
      }),
    );
    assert.equal(explicitCfg.components[2]?.verify?.includeDependencySetup, false);
    assert.deepEqual(explicitCfg.components[2]?.verify?.setupComponents, ["shared"]);

    const invalidCfg = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        components: [
          {
            id: "fe",
            name: "Frontend",
            verify: {
              setupComponents: ["nonexistent"],
              tests: [{ name: "e2e", command: "pnpm test:e2e" }],
            },
          },
        ],
      }),
    );
    assert.equal(invalidCfg.success, false);
  });

  it("validates runtime.toolchains and runtime.requireBins and rejects injection/traversal payloads", () => {
    const valid = ProjectConfigV3Schema.parse(
      minimalConfig({
        runtime: {
          toolchains: {
            dotnet: "8",
            pnpm: "9.15.0",
            "npm:typescript": "5.7.0",
            "ubi:sharkdp/bat": "latest",
          },
          requireBins: ["dotnet", "node", "g++", "python3.12"],
        },
      }),
    );
    assert.equal(valid.runtime.image, DEFAULT_RUNTIME_IMAGE);
    assert.deepEqual(valid.runtime.toolchains, {
      dotnet: "8",
      pnpm: "9.15.0",
      "npm:typescript": "5.7.0",
      "ubi:sharkdp/bat": "latest",
    });
    assert.deepEqual(valid.runtime.requireBins, ["dotnet", "node", "g++", "python3.12"]);

    for (const badName of ["", "dotnet\n[evil]", 'bad"key', "../dotnet", "foo..bar", "-flag", "has space", "a;id"]) {
      assert.equal(ToolchainNameSchema.safeParse(badName).success, false, `Expected toolchain name "${badName}" to fail`);
      const res = ProjectConfigV3Schema.safeParse(minimalConfig({ runtime: { toolchains: { [badName]: "1.0.0" } } }));
      assert.equal(res.success, false, `Expected config with toolchain name "${badName}" to fail`);
    }

    for (const badVersion of ["", '8"\n[evil]', "1..2", "../8", "-8", "8;id", "8 0", "latest$x"]) {
      assert.equal(ToolchainVersionSchema.safeParse(badVersion).success, false, `Expected version "${badVersion}" to fail`);
      const res = ProjectConfigV3Schema.safeParse(minimalConfig({ runtime: { toolchains: { dotnet: badVersion } } }));
      assert.equal(res.success, false, `Expected config with toolchain version "${badVersion}" to fail`);
    }

    for (const badBin of ["", "git;rm -rf /", "../git", "foo..bar", "/usr/bin/git", "-v", "git\nid", "$(whoami)"]) {
      assert.equal(RequiredBinSchema.safeParse(badBin).success, false, `Expected requireBin "${badBin}" to fail`);
      const res = ProjectConfigV3Schema.safeParse(minimalConfig({ runtime: { requireBins: [badBin] } }));
      assert.equal(res.success, false, `Expected config with requireBin "${badBin}" to fail`);
    }

    for (const badImg of ["", "   ", "--privileged", "ubuntu:24.04\nEVIL", "ubuntu 24.04"]) {
      const res = ProjectConfigV3Schema.safeParse(minimalConfig({ runtime: { image: badImg } }));
      assert.equal(res.success, false, `Expected runtime.image "${badImg}" to fail`);
    }
  });
});

describe("hashProjectConfig & extractSecretRefs", () => {
  it("computes deterministic sha256 matching node:crypto", () => {
    const cfg: ProjectConfigV3 = ProjectConfigV3Schema.parse(minimalConfig());
    const sortKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(sortKeys);
      if (value !== null && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => [k, sortKeys(v)]),
        );
      }
      return value;
    };
    const expected = createHash("sha256").update(JSON.stringify(sortKeys(cfg))).digest("hex");
    assert.equal(hashProjectConfig(cfg), expected);
    assert.equal(hashProjectConfig(cfg), hashProjectConfig(ProjectConfigV3Schema.parse(minimalConfig())));

    // Reordered keys in nested objects + shared object refs produce identical hashes
    const sharedCmd = { name: "typecheck", command: "pnpm typecheck", env: { B: "2", A: "1" } };
    const cfgA = ProjectConfigV3Schema.parse({
      ...minimalConfig(),
      runtime: { globalSetup: [sharedCmd], env: { Z: "9", A: "1" } },
      components: [{ id: "app", name: "App", setup: [sharedCmd], checks: [sharedCmd] }],
    });
    const cfgB = ProjectConfigV3Schema.parse({
      ...minimalConfig(),
      runtime: { globalSetup: [{ command: "pnpm typecheck", name: "typecheck", env: { A: "1", B: "2" } }], env: { A: "1", Z: "9" } },
      components: [
        {
          id: "app",
          name: "App",
          setup: [{ name: "typecheck", command: "pnpm typecheck", env: { A: "1", B: "2" } }],
          checks: [{ command: "pnpm typecheck", name: "typecheck", env: { B: "2", A: "1" } }],
        },
      ],
    });
    assert.equal(hashProjectConfig(cfgA), hashProjectConfig(cfgB));
  });

  it("extracts secret refs from nested templates (commands, processes, sidecars, envFiles, deployTargets, providers)", () => {
    const cfg = ProjectConfigV3Schema.parse(
      minimalConfig({
        runtime: {
          env: { NPM_TOKEN: "${{ secrets.NPM_TOKEN }}" },
          globalSetup: [{ name: "login", command: "echo ok", env: { REG_KEY: "${{ secrets.REG_SECRET }}" } }],
          sidecars: [
            {
              name: "postgres",
              image: "postgres:16-alpine",
              ports: [5432],
              env: { POSTGRES_PASSWORD: "${{ secrets.DB_PASS }}" },
            },
          ],
        },
        agent: {
          providers: {
            openai: { baseUrl: "https://api.openai.com/v1", apiKeySecret: "OPENAI_API_KEY" },
          },
        },
        components: [
          {
            id: "app",
            name: "App",
            checks: [{ name: "chk", command: "pnpm check", env: { CHK_TOK: "${{ secrets.CHK_SECRET }}" } }],
            envFiles: [{ path: ".env", content: "API_KEY=${{ secrets.APP_API_KEY }}\nDB=${{ secrets.DB_PASS }}" }],
            verify: {
              processes: [
                { name: "srv", command: "pnpm start", readyUrl: "http://127.0.0.1:3000", env: { PROC_KEY: "${{ secrets.PROC_SECRET }}" } },
              ],
              tests: [{ name: "e2e", command: "pnpm test" }],
            },
          },
        ],
        deployTargets: [
          {
            id: "cf",
            name: "CF",
            componentId: "app",
            provider: "cloudflare-worker",
            config: { apiToken: "${{ secrets.CF_TOKEN }}" },
          },
        ],
      }),
    );

    const refs = extractSecretRefs(cfg).sort();
    assert.deepEqual(refs, [
      "APP_API_KEY",
      "CF_TOKEN",
      "CHK_SECRET",
      "DB_PASS",
      "NPM_TOKEN",
      "OPENAI_API_KEY",
      "PROC_SECRET",
      "REG_SECRET",
    ]);
  });
});

describe("CreateProjectSchema & UpdateProjectSchema", () => {
  it("validates project creation and partial updates with v3 config", () => {
    const cfg = minimalConfig();
    const created = CreateProjectSchema.parse({
      repository: { owner: "acme", repo: "acme-app" },
      config: cfg,
      secrets: { GITHUB_TOKEN: "ghp_123" },
    });
    assert.equal(created.repository.defaultBranch, "main");
    assert.equal(created.maxConcurrentTasks, 3);
    assert.equal(created.config.version, 3);

    const updated = UpdateProjectSchema.parse({
      name: "Updated Name",
      secrets: { OPENAI_API_KEY: "sk-test" },
    });
    assert.equal(updated.name, "Updated Name");
    assert.equal(updated.secrets?.OPENAI_API_KEY, "sk-test");
  });

  it("defaults ProjectConfigV3 agent.models to opencode/deepseek-v4.1-flash-free", () => {
    const cfg = ProjectConfigV3Schema.parse(minimalConfig());
    assert.deepEqual(cfg.agent.models, {
      developer: "opencode/deepseek-v4.1-flash-free",
      fast: "opencode/deepseek-v4.1-flash-free",
    });
  });

  it("validates UpdateProjectSettingsSchema, AvailableModelsResponseSchema, and API_PATHS.modelsForProject", () => {
    assert.equal(UpdateProjectSettingsSchema.safeParse({}).success, false);
    assert.equal(
      UpdateProjectSettingsSchema.safeParse({
        models: { developer: "opencode/beam-free", fast: "opencode/deepseek-v4.1-flash-free" },
      }).success,
      true,
    );
    assert.equal(
      UpdateProjectSettingsSchema.safeParse({
        models: { developer: "opencode-go/claude-haiku-5-5", fast: "opencode/deepseek-v4.1-flash-free" },
      }).success,
      true,
    );
    assert.equal(
      UpdateProjectSettingsSchema.safeParse({
        maxConcurrentTasks: 5,
        models: { developer: "  ", fast: "opencode/beam-free" },
      }).success,
      false,
    );
    for (const badModel of [
      "opencode/model with space",
      "opencode/model\nnewline",
      "opencode/model\ttab",
      "opencode/model\0null",
      "opencode/model\x07ctrl",
    ]) {
      assert.equal(
        UpdateProjectSettingsSchema.safeParse({
          models: { developer: badModel, fast: "opencode/beam-free" },
        }).success,
        false,
        `expected ${JSON.stringify(badModel)} to be rejected`,
      );
    }

    const parsedModels = AvailableModelsResponseSchema.parse({
      models: [
        {
          id: "opencode-go/claude-haiku-5-5",
          rawId: "claude-haiku-5-5",
          provider: "opencode-go",
          label: "claude-haiku-5-5",
          free: false,
          tier: "go",
        },
        {
          id: "opencode/deepseek-v4.1-flash-free",
          rawId: "deepseek-v4.1-flash-free",
          provider: "opencode",
          label: "deepseek-v4.1-flash-free",
          free: true,
        },
      ],
      defaultModels: {
        developer: "opencode/deepseek-v4.1-flash-free",
        fast: "opencode/deepseek-v4.1-flash-free",
      },
      source: "opencode",
      warning: null,
    });
    assert.equal(parsedModels.models.length, 2);
    assert.equal(parsedModels.models[0]?.tier, "go");
    assert.equal(parsedModels.models[1]?.tier, undefined);

    assert.equal(API_PATHS.models, "/models");
    assert.equal(API_PATHS.modelsForProject(), "/models");
    assert.equal(API_PATHS.modelsForProject("proj 1"), "/models?projectId=proj+1");
    assert.equal(API_PATHS.modelsForProject("proj-1", true), "/models?projectId=proj-1&refresh=true");
    assert.equal(API_PATHS.modelsForProject(undefined, true), "/models?refresh=true");
  });

  it("validates GITHUB_CHECKS stage config and check filter matching", () => {
    const valid = ProjectConfigV3Schema.parse(
      minimalConfig({
        pipeline: [
          { id: "dev", name: "Development", kind: "DEVELOPMENT" },
          {
            id: "github-checks",
            name: "GitHub PR Checks",
            kind: "GITHUB_CHECKS",
            include: ["*fallow*"],
            exclude: ["Vercel*"],
            requireAtLeastOne: true,
            waitForAppearanceSec: 45,
            timeoutSec: 600,
          },
          { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW" },
        ],
      }),
    );
    const ghStage = valid.pipeline[1];
    assert.equal(ghStage?.kind, "GITHUB_CHECKS");
    if (ghStage?.kind === "GITHUB_CHECKS") {
      assert.deepEqual(ghStage.include, ["*fallow*"]);
      assert.deepEqual(ghStage.exclude, ["Vercel*"]);
      assert.equal(ghStage.requireAtLeastOne, true);
    }

    const rejectWithoutDev = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        pipeline: [
          { id: "gh", name: "GH Checks", kind: "GITHUB_CHECKS", onFailure: "reject_to_dev" },
          { id: "dev", name: "Development", kind: "DEVELOPMENT" },
        ],
      }),
    );
    assert.equal(rejectWithoutDev.success, false);

    const failWithoutDev = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        pipeline: [{ id: "gh", name: "GH Checks", kind: "GITHUB_CHECKS", onFailure: "fail" }],
      }),
    );
    assert.equal(failWithoutDev.success, true);

    assert.equal(matchesCheckPattern("fallow", "*fallow*"), true);
    assert.equal(matchesCheckPattern("Fallow Code Analysis", "*fallow*"), true);
    assert.equal(matchesCheckPattern("Vercel – web-app", "Vercel*"), true);
    assert.equal(matchesCheckPattern("Fallow Code Analysis", "fallow"), true);
    assert.equal(matchesCheckFilter("fallow", ["*fallow*"], ["Vercel*"]), true);
    assert.equal(matchesCheckFilter("Fallow Code Analysis", ["*fallow*"], ["Vercel*"]), true);
    assert.equal(matchesCheckFilter("Vercel – web-app", ["*fallow*"], ["Vercel*"]), false);
    assert.equal(matchesCheckFilter("Vercel – web-app", [], ["Vercel*"]), false);
    assert.equal(matchesCheckFilter("Proof", [], ["Vercel*"]), true);
  });

  it("validates remote and local agent.mcpServers configs, uniqueness, headers, cwd, and API test contracts", () => {
    const valid = ProjectConfigV3Schema.parse(
      minimalConfig({
        agent: {
          mcpServers: [
            {
              type: "remote",
              id: "figma",
              name: "Figma Remote MCP",
              url: "https://mcp.figma.com/mcp",
              apiKeySecret: "${{ secrets.FIGMA_TOKEN }}",
              headers: { "X-Tenant": "acme" },
              stages: ["PLANNING", "DEVELOPMENT"],
              allowedTools: ["figma_get_*"],
            },
            {
              type: "local",
              id: "jira",
              name: "Jira stdio MCP",
              command: ["npx", "-y", "@sooperset/mcp-atlassian"],
              cwd: ".",
              env: { JIRA_API_TOKEN: "${{ secrets.JIRA_API_TOKEN }}" },
              stages: ["PLANNING", "DEVELOPMENT", "AGENT_REVIEW"],
            },
          ],
        },
      }),
    );
    assert.equal(valid.agent.mcpServers.length, 2);
    assert.equal(valid.agent.mcpServers[0]?.timeoutMs, 30_000);
    assert.equal(valid.agent.mcpServers[0]?.enabled, true);
    assert.equal(valid.agent.mcpServers[1]?.type, "local");

    const dupIds = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        agent: {
          mcpServers: [
            { type: "remote", id: "shared-id", url: "https://mcp.example.com/a" },
            { type: "local", id: "shared-id", command: ["npx", "-y", "some-mcp"] },
          ],
        },
      }),
    );
    assert.equal(dupIds.success, false);

    const badLocalCwd = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        agent: {
          mcpServers: [
            { type: "local", id: "jira", command: ["npx", "-y", "some-mcp"], cwd: "../outside" },
          ],
        },
      }),
    );
    assert.equal(badLocalCwd.success, false);

    const forbiddenHeader = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        agent: {
          mcpServers: [
            {
              type: "remote",
              id: "figma",
              url: "https://mcp.figma.com/mcp",
              headers: { Cookie: "session=abc" },
            },
          ],
        },
      }),
    );
    assert.equal(forbiddenHeader.success, false);

    const invalidSecret = ProjectConfigV3Schema.safeParse(
      minimalConfig({
        agent: {
          mcpServers: [
            {
              type: "remote",
              id: "figma",
              url: "https://mcp.figma.com/mcp",
              apiKeySecret: "raw-inline-secret-not-allowed",
            },
          ],
        },
      }),
    );
    assert.equal(invalidSecret.success, false);

    assert.equal(
      API_PATHS.testProjectMcpServer("proj-1", "figma"),
      "/projects/proj-1/mcp-servers/figma/test",
    );
    const probed = McpServerTestResultSchema.parse({
      ok: true,
      serverName: "figma",
      protocolVersion: "2025-03-26",
      toolCount: 2,
      toolNames: ["figma_get_file", "figma_get_node"],
      latencyMs: 42,
    });
    assert.equal(probed.error, null);
  });

  it("validates ProjectConfigV3 preview block defaults and component references", () => {
    const base = minimalConfig();
    const withPreview = ProjectConfigV3Schema.parse({
      ...base,
      preview: {
        componentId: "app",
        processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:5173" }],
        expose: { port: 5173 },
      },
    });
    assert.equal(withPreview.preview?.enabled, true);
    assert.equal(withPreview.preview?.expose.path, "/");
    assert.equal(withPreview.preview?.expose.rewriteHost, true);
    assert.equal(withPreview.preview?.ttlMinutes, 30);
    assert.equal(withPreview.preview?.autoStartOnHumanReview, false);

    for (const badPath of ["no-leading-slash", "//evil.com", "/\\evil.com", "/app\r\nInjected: 1", "/app\0"]) {
      assert.equal(
        ProjectConfigV3Schema.safeParse({
          ...base,
          preview: {
            processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:5173" }],
            expose: { port: 5173, path: badPath },
          },
        }).success,
        false,
        `Expected preview.expose.path "${badPath}" to be rejected`,
      );
    }

    assert.equal(
      ProjectConfigV3Schema.safeParse({
        ...base,
        preview: {
          processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:5173" }],
          expose: { port: 5173, path: "/app/sub?tab=1" },
        },
      }).success,
      true,
    );

    assert.equal(
      ProjectConfigV3Schema.safeParse({
        ...base,
        preview: {
          componentId: "missing",
          processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:5173" }],
          expose: { port: 5173 },
        },
      }).success,
      false,
    );

    assert.equal(
      ProjectConfigV3Schema.safeParse({
        ...base,
        preview: {
          setupComponents: ["missing"],
          processes: [{ name: "web", command: "pnpm dev", readyUrl: "http://127.0.0.1:5173" }],
          expose: { port: 5173 },
        },
      }).success,
      false,
    );
  });
});
