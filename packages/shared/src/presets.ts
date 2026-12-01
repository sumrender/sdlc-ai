import { DEFAULT_RUNTIME_IMAGE, ProjectConfigV3Schema, type ProjectConfigV3 } from "./config";

export interface PresetDefinition {
  id: string;
  name: string;
  description: string;
  tags: readonly string[];
  config: ProjectConfigV3;
}

const staticSpaConfig: ProjectConfigV3 = ProjectConfigV3Schema.parse({
  version: 3,
  runtime: {
    toolchains: { pnpm: "9.15.0" },
    globalSetup: [{ name: "install", command: "pnpm install" }],
  },
  components: [
    {
      id: "web",
      name: "Static SPA",
      dir: ".",
      paths: ["src/**", "e2e/**", "index.html", "package.json", "vite.config.*"],
      setup: [],
      checks: [
        { name: "typecheck", command: "pnpm typecheck" },
        { name: "build", command: "pnpm build" },
      ],
      unitTests: [{ name: "vitest", command: "pnpm test -- --run" }],
      verify: {
        runner: "playwright",
        processes: [
          {
            name: "web",
            command: "pnpm preview --host 127.0.0.1 --port 4173",
            readyUrl: "http://127.0.0.1:4173",
          },
        ],
        tests: [{ name: "playwright", command: "npx playwright test" }],
        artifactsDir: "test-results",
        coverage: {
          enabled: true,
          writeTestsOnMiss: true,
          testDir: "e2e",
          maxRejectLoops: 1,
        },
      },
    },
  ],
  reviewers: [
    {
      id: "frontend",
      name: "Frontend Reviewer",
      preset: "frontend",
      checklist: [
        "Verify component state, accessibility, and responsive layout",
        "Ensure async states show loading and error feedback",
      ],
      appliesTo: ["web"],
    },
    {
      id: "security",
      name: "Security Reviewer",
      preset: "security",
      checklist: [
        "Check for XSS sinks, unsafe innerHTML, and leaked client secrets",
      ],
      appliesTo: "all",
    },
  ],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
    { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
    { id: "verify-web", name: "Verify SPA", kind: "VERIFY_COMPONENT", componentId: "web" },
    { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "security"] },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
  ],
});

const nodeMonorepoConfig: ProjectConfigV3 = ProjectConfigV3Schema.parse({
  version: 3,
  runtime: {
    toolchains: { pnpm: "9.15.0" },
    globalSetup: [{ name: "install", command: "pnpm install" }],
    sidecars: [
      {
        name: "postgres",
        image: "postgres:16-alpine",
        ports: [5432],
        env: {
          POSTGRES_USER: "app",
          POSTGRES_PASSWORD: "app",
          POSTGRES_DB: "app",
        },
        readyCmd: "pg_isready -h 127.0.0.1 -p 5432 -U app",
      },
    ],
  },
  components: [
    {
      id: "shared",
      name: "Shared Package",
      dir: "packages/shared",
      paths: ["packages/shared/**"],
      checks: [{ name: "typecheck", command: "pnpm --filter @app/shared typecheck" }],
      unitTests: [{ name: "unit", command: "pnpm --filter @app/shared test" }],
    },
    {
      id: "api",
      name: "API Server",
      dir: "apps/api",
      paths: ["apps/api/**"],
      dependsOn: ["shared"],
      checks: [
        { name: "typecheck", command: "pnpm --filter @app/api typecheck" },
        { name: "build", command: "pnpm --filter @app/api build" },
      ],
      unitTests: [{ name: "unit", command: "pnpm --filter @app/api test" }],
      envFiles: [
        {
          path: "apps/api/.env",
          content: "DATABASE_URL=postgres://app:app@127.0.0.1:5432/app\nPORT=4000\n",
        },
      ],
    },
    {
      id: "web",
      name: "Web App",
      dir: "apps/web",
      paths: ["apps/web/**"],
      dependsOn: ["shared", "api"],
      checks: [
        { name: "typecheck", command: "pnpm --filter @app/web typecheck" },
        { name: "build", command: "pnpm --filter @app/web build" },
      ],
      verify: {
        runner: "playwright",
        prepare: [{ name: "db-migrate", command: "pnpm --filter @app/api db:migrate" }],
        processes: [
          {
            name: "api",
            command: "pnpm --filter @app/api start",
            readyUrl: "http://127.0.0.1:4000/health",
          },
          {
            name: "web",
            command: "pnpm --filter @app/web preview --host 127.0.0.1 --port 4173",
            readyUrl: "http://127.0.0.1:4173",
          },
        ],
        tests: [{ name: "playwright", command: "pnpm --filter @app/web test:e2e" }],
        artifactsDir: "apps/web/test-results",
      },
    },
  ],
  reviewers: [
    {
      id: "frontend",
      name: "Frontend Reviewer",
      preset: "frontend",
      checklist: ["Verify UI states, types, and accessibility"],
      appliesTo: ["web", "shared"],
    },
    {
      id: "backend",
      name: "Backend Reviewer",
      preset: "backend",
      checklist: ["Verify Zod validation, SQL migrations, and error handling"],
      appliesTo: ["api", "shared"],
    },
    {
      id: "security",
      name: "Security Reviewer",
      preset: "security",
      checklist: ["Audit auth boundaries, input validation, and secret handling"],
      appliesTo: "all",
    },
  ],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
    { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
    { id: "verify-web", name: "E2E Verification", kind: "VERIFY_COMPONENT", componentId: "web" },
    { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "backend", "security"] },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
  ],
});

const fullstackPostgresConfig: ProjectConfigV3 = ProjectConfigV3Schema.parse({
  version: 3,
  runtime: {
    sidecars: [
      {
        name: "postgres",
        image: "postgres:16-alpine",
        ports: [5432],
        env: {
          POSTGRES_USER: "app",
          POSTGRES_PASSWORD: "app",
          POSTGRES_DB: "app",
        },
        readyCmd: "pg_isready -h 127.0.0.1 -p 5432 -U app",
      },
    ],
  },
  scope: {
    globalPaths: [],
    ignorePaths: ["**/*.md", "docs/**"],
  },
  components: [
    {
      id: "backend",
      name: "Backend Service",
      dir: "be",
      paths: ["be/**"],
      setup: [{ name: "install-be", command: "npm ci", cwd: "be" }],
      checks: [
        { name: "typecheck-be", command: "npm run typecheck", cwd: "be" },
        { name: "build-be", command: "npm run build", cwd: "be" },
      ],
      unitTests: [{ name: "test-be", command: "npm test", cwd: "be" }],
      envFiles: [
        {
          path: "be/.env",
          content: "DATABASE_URL=postgres://app:app@127.0.0.1:5432/app\nPORT=4000\n",
        },
      ],
    },
    {
      id: "frontend",
      name: "Frontend App",
      dir: "fe",
      paths: ["fe/**"],
      dependsOn: ["backend"],
      setup: [{ name: "install-fe", command: "npm ci", cwd: "fe" }],
      checks: [{ name: "build-fe", command: "npm run build", cwd: "fe" }],
      verify: {
        runner: "playwright",
        processes: [
          {
            name: "backend",
            command: "npm start",
            cwd: "be",
            readyUrl: "http://127.0.0.1:4000/health",
          },
          {
            name: "frontend",
            command: "npm run preview -- --host 127.0.0.1 --port 4173",
            cwd: "fe",
            readyUrl: "http://127.0.0.1:4173",
          },
        ],
        tests: [{ name: "playwright", command: "npx playwright test", cwd: "fe" }],
        artifactsDir: "fe/test-results",
      },
    },
  ],
  reviewers: [
    {
      id: "frontend",
      name: "Frontend Reviewer",
      preset: "frontend",
      checklist: ["Check component rendering, forms, and API error handling"],
      appliesTo: ["frontend"],
    },
    {
      id: "backend",
      name: "Backend Reviewer",
      preset: "backend",
      checklist: ["Check database queries, schema validation, and HTTP status codes"],
      appliesTo: ["backend"],
    },
  ],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
    { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
    { id: "verify-fe", name: "Verify Fullstack", kind: "VERIFY_COMPONENT", componentId: "frontend" },
    { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "backend"] },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
  ],
});

const dotnetSpaPostgresConfig: ProjectConfigV3 = ProjectConfigV3Schema.parse({
  version: 3,
  runtime: {
    image: DEFAULT_RUNTIME_IMAGE,
    toolchains: { dotnet: "8" },
    requireBins: ["dotnet", "node", "npm"],
    resources: { cpu: 2, memoryMb: 6144 },
    sidecars: [
      {
        name: "postgres",
        image: "postgres:15-alpine",
        ports: [5432],
        env: {
          POSTGRES_USER: "postgres",
          POSTGRES_PASSWORD: "devpassword",
          POSTGRES_DB: "appdb",
        },
        readyCmd: "pg_isready -h 127.0.0.1 -p 5432 -U postgres",
      },
    ],
  },
  scope: {
    globalPaths: [],
    ignorePaths: ["**/*.md", "docs/**"],
  },
  components: [
    {
      id: "backend",
      name: ".NET 8 API",
      dir: "be",
      paths: ["be/**"],
      setup: [{ name: "dotnet-restore", command: "dotnet restore", cwd: "be" }],
      checks: [{ name: "dotnet-build", command: "dotnet build --no-restore", cwd: "be" }],
      unitTests: [{ name: "dotnet-test", command: "dotnet test --no-build", cwd: "be" }],
      envFiles: [
        {
          path: "be/appsettings.Development.json",
          content: JSON.stringify(
            {
              ConnectionStrings: {
                DefaultConnection: "Host=127.0.0.1;Port=5432;Database=appdb;Username=postgres;Password=devpassword",
              },
            },
            null,
            2,
          ),
        },
      ],
    },
    {
      id: "frontend",
      name: "Angular SPA",
      dir: "fe",
      paths: ["fe/**"],
      dependsOn: ["backend"],
      setup: [{ name: "npm-ci", command: "npm ci", cwd: "fe" }],
      checks: [{ name: "ng-build", command: "npm run build", cwd: "fe" }],
      unitTests: [{ name: "ng-test", command: "npm test -- --watch=false", cwd: "fe", optional: true }],
      verify: {
        runner: "playwright",
        prepare: [{ name: "ef-migrate", command: "dotnet ef database update", cwd: "be", optional: true }],
        processes: [
          {
            name: "dotnet-api",
            command: "dotnet run --no-build --urls http://127.0.0.1:5000",
            cwd: "be",
            readyUrl: "http://127.0.0.1:5000/health",
          },
          {
            name: "angular-dev",
            command: "npx ng serve --host 127.0.0.1 --port 4200",
            cwd: "fe",
            readyUrl: "http://127.0.0.1:4200",
          },
        ],
        tests: [{ name: "playwright", command: "npx playwright test", cwd: "fe" }],
        artifactsDir: "fe/test-results",
      },
    },
  ],
  reviewers: [
    {
      id: "frontend",
      name: "Angular Reviewer",
      preset: "frontend",
      checklist: ["Review Angular standalone components, signals, and RxJS cleanup"],
      appliesTo: ["frontend"],
    },
    {
      id: "backend",
      name: ".NET Reviewer",
      preset: "backend",
      checklist: ["Review EF Core migrations, controller DTOs, and transaction boundaries"],
      appliesTo: ["backend"],
    },
  ],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
    { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
    { id: "verify-app", name: "Playwright E2E", kind: "VERIFY_COMPONENT", componentId: "frontend" },
    { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["frontend", "backend"] },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
  ],
});

const cloudflareWorkersConfig: ProjectConfigV3 = ProjectConfigV3Schema.parse({
  version: 3,
  runtime: {
    toolchains: { pnpm: "9.15.0" },
    globalSetup: [{ name: "install", command: "pnpm install" }],
  },
  components: [
    {
      id: "api-worker",
      name: "API Worker",
      dir: "backend",
      paths: ["backend/**"],
      checks: [{ name: "tsc-backend", command: "npx tsc -p backend/tsconfig.json --noEmit" }],
      unitTests: [{ name: "test-backend", command: "pnpm run test:be" }],
    },
    {
      id: "frontend-worker",
      name: "Frontend Worker",
      dir: "frontend",
      paths: ["frontend/**"],
      dependsOn: ["api-worker"],
      checks: [
        { name: "tsc-frontend", command: "npx tsc -p frontend/tsconfig.json --noEmit" },
        { name: "build-frontend", command: "pnpm run build" },
      ],
      unitTests: [{ name: "test-frontend", command: "pnpm run test:fe" }],
    },
  ],
  reviewers: [
    {
      id: "general",
      name: "Workers Reviewer",
      preset: "general",
      checklist: [
        "Verify Cloudflare Worker bindings, D1 queries, and edge token verification",
        "Check TypeScript strictness across workers",
      ],
      appliesTo: "all",
    },
  ],
  deployTargets: [
    {
      id: "cf-api",
      name: "Cloudflare API Worker",
      componentId: "api-worker",
      provider: "cloudflare-worker",
      config: {
        workerName: "app-api-worker",
        accountId: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
        apiToken: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
      },
    },
    {
      id: "cf-fe",
      name: "Cloudflare Frontend Worker",
      componentId: "frontend-worker",
      provider: "cloudflare-worker",
      config: {
        workerName: "app-fe-worker",
        accountId: "${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
        apiToken: "${{ secrets.CLOUDFLARE_API_TOKEN }}",
      },
    },
  ],
  pipeline: [
    { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
    { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
    { id: "agent-review", name: "Agent Review", kind: "AGENT_REVIEW", reviewerIds: ["general"] },
    { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
    { id: "deploy", name: "Deploy Workers", kind: "DEPLOY", deployTargetIds: ["cf-api", "cf-fe"] },
  ],
});

export const PRESETS: readonly PresetDefinition[] = [
  {
    id: "static-spa",
    name: "Static SPA (Vite / Angular)",
    description: "Single-component browser SPA with Vitest unit tests and Playwright verification.",
    tags: ["spa", "vite", "angular", "playwright"],
    config: staticSpaConfig,
  },
  {
    id: "node-monorepo",
    name: "Node / TypeScript Monorepo",
    description: "pnpm monorepo with shared, api, and web components plus Postgres 16 sidecar and Playwright.",
    tags: ["monorepo", "pnpm", "postgres", "playwright"],
    config: nodeMonorepoConfig,
  },
  {
    id: "fullstack-postgres",
    name: "Fullstack FE + BE + Postgres",
    description: "Split fe/ and be/ directories without a root package.json, Postgres 16 sidecar, and Playwright.",
    tags: ["fullstack", "postgres", "playwright"],
    config: fullstackPostgresConfig,
  },
  {
    id: "dotnet-spa-postgres",
    name: ".NET 8 + Angular SPA + Postgres",
    description: "Angular frontend + .NET 8 backend with Postgres 15 sidecar and mise dotnet@8 toolchain.",
    tags: ["dotnet8", "angular", "postgres", "playwright"],
    config: dotnetSpaPostgresConfig,
  },
  {
    id: "cloudflare-workers",
    name: "Cloudflare Workers",
    description: "Multi-worker pnpm repo with per-component tsc -p checks and Cloudflare Worker deploy targets.",
    tags: ["cloudflare", "workers", "typescript"],
    config: cloudflareWorkersConfig,
  },
] as const;

export const PRESETS_BY_ID: Readonly<Record<string, PresetDefinition>> = Object.fromEntries(
  PRESETS.map((p) => [p.id, p]),
);
