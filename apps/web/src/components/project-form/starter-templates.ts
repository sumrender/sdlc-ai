import { ProjectConfigV3Schema, type ProjectConfigV3 } from "@sdlc-ai/shared";

export interface StarterTemplate {
  id: string;
  label: string;
  description: string;
  config: ProjectConfigV3;
}

export const STARTER_TEMPLATES: readonly StarterTemplate[] = [
  {
    id: "node-vite-spa",
    label: "Node / Vite SPA",
    description: "TypeScript frontend with typecheck, build, and unit tests",
    config: ProjectConfigV3Schema.parse({
      version: 3,
      runtime: {
        toolchains: { pnpm: "9" },
        globalSetup: [{ name: "install", command: "pnpm install --frozen-lockfile" }],
      },
      components: [
        {
          id: "web",
          name: "Web App",
          dir: ".",
          paths: ["src/**", "index.html", "package.json"],
          testPaths: ["src/**/*.test.*"],
          checks: [
            { name: "typecheck", command: "pnpm typecheck" },
            { name: "build", command: "pnpm build" },
          ],
          unitTests: [{ name: "unit", command: "pnpm test" }],
        },
      ],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    }),
  },
  {
    id: "node-api-postgres",
    label: "Node API + Postgres",
    description: "Backend service with a Postgres 16 sidecar and DB secret",
    config: ProjectConfigV3Schema.parse({
      version: 3,
      runtime: {
        toolchains: { pnpm: "9" },
        env: {
          DATABASE_URL: "postgres://postgres:${{ secrets.DB_PASSWORD }}@postgres:5432/app",
        },
        globalSetup: [{ name: "install", command: "pnpm install --frozen-lockfile" }],
        sidecars: [
          {
            name: "postgres",
            image: "postgres:16-alpine",
            ports: [5432],
            env: {
              POSTGRES_USER: "postgres",
              POSTGRES_PASSWORD: "${{ secrets.DB_PASSWORD }}",
              POSTGRES_DB: "app",
            },
            readyTimeoutSec: 60,
          },
        ],
      },
      components: [
        {
          id: "api",
          name: "Backend API",
          dir: ".",
          paths: ["src/**", "package.json"],
          testPaths: ["src/**/*.test.*"],
          checks: [{ name: "typecheck", command: "pnpm typecheck" }],
          unitTests: [{ name: "unit", command: "pnpm test" }],
        },
      ],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    }),
  },
  {
    id: "python-fastapi",
    label: "Python / FastAPI",
    description: "Python 3.12 + uv service with ruff checks and pytest",
    config: ProjectConfigV3Schema.parse({
      version: 3,
      runtime: {
        toolchains: { python: "3.12", uv: "latest" },
        globalSetup: [{ name: "install", command: "uv sync" }],
      },
      components: [
        {
          id: "api",
          name: "FastAPI Service",
          dir: ".",
          paths: ["app/**", "tests/**", "pyproject.toml"],
          testPaths: ["tests/**/*.py"],
          checks: [{ name: "lint", command: "uv run ruff check ." }],
          unitTests: [{ name: "pytest", command: "uv run pytest" }],
        },
      ],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    }),
  },
  {
    id: "minimal-check-only",
    label: "Minimal Check-Only",
    description: "Lightweight single-component manifest running npm test",
    config: ProjectConfigV3Schema.parse({
      version: 3,
      components: [
        {
          id: "app",
          name: "Application",
          dir: ".",
          paths: ["**"],
          checks: [{ name: "test", command: "npm test" }],
        },
      ],
      pipeline: [
        { id: "planning", name: "Planning", kind: "PLANNING", requireApproval: true },
        { id: "development", name: "Development", kind: "DEVELOPMENT", maxCheckFixLoops: 2 },
        { id: "human-review", name: "Human Review", kind: "HUMAN_REVIEW", allowMerge: true },
      ],
    }),
  },
];
