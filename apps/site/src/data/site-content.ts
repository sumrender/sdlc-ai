export const GITHUB_REPO_URL = "https://github.com/sumrender/sdlc-ai";
export const DEMO_VIDEO_URL = "https://drive.google.com/file/d/1M68KbXx7560ukndh5eSSoWD7BRFZ_DbY/view";
export const DEFAULT_MCP_URL = "https://sdlc.sumrender.in/mcp";
export const DEFAULT_SIGN_IN_URL = "https://sdlc.sumrender.in/api/auth/github";

export interface NavItem {
  readonly label: string;
  readonly href: string;
}

export const SITE_NAV_ITEMS: readonly NavItem[] = [
  { label: "Product", href: "#product" },
  { label: "Try MCP", href: "#try-mcp" },
  { label: "Security", href: "#security" },
  { label: "Self-Host", href: "#self-host" },
];

export interface HeroStageEvidence {
  readonly id: string;
  readonly timestamp: string;
  readonly shortLabel: string;
  readonly stageKind: string;
  readonly badgeText: string;
  readonly summaryTitle: string;
  readonly logHeaderLeft: string;
  readonly logHeaderRight: string;
  readonly logLines: readonly string[];
  readonly metrics: ReadonlyArray<{ readonly label: string; readonly value: string }>;
}

export const HERO_PIPELINE_STAGES: readonly HeroStageEvidence[] = [
  {
    id: "planning",
    timestamp: "00:00",
    shortLabel: "PLANNING",
    stageKind: "PLANNING",
    badgeText: "PASS",
    summaryTitle: "Plan written & single clarifying question answered",
    logHeaderLeft: "stage=PLANNING · branch=task/142-webhook-idempotency · container=sbx_91a",
    logHeaderRight: "14,280 in / 1,940 out",
    logLines: [
      "✓ Inspected repository checkout-platform via read-only sandbox mount",
      "✓ Asked 1 scoped clarifying question: 'Use unique index + Redis NX lock?' → Answered",
      "✓ Plan approved in control plane · preserved sandbox container for DEVELOPMENT",
    ],
    metrics: [
      { label: "Agent", value: "Planner" },
      { label: "Gate", value: "Approved" },
      { label: "Sandbox", value: "sbx_91a" },
    ],
  },
  {
    id: "development",
    timestamp: "00:48",
    shortLabel: "DEVELOPMENT",
    stageKind: "DEVELOPMENT",
    badgeText: "PR #89",
    summaryTitle: "Code implemented, checks green, PR #89 opened",
    logHeaderLeft: "stage=DEVELOPMENT · /proxy/git branch-locked to task/142-webhook-idempotency",
    logHeaderRight: "commit 7a4c91b",
    logLines: [
      "✓ Applied Drizzle migration + idempotency middleware inside shared workspace",
      "✓ Passed repo typecheck & unit tests (142/142 passing)",
      "✓ Pushed commit 7a4c91b & opened pull request #89 with zero raw GitHub tokens",
    ],
    metrics: [
      { label: "Check loop", value: "1 / 2" },
      { label: "Git proxy", value: "Branch-locked" },
      { label: "Tokens", value: "62.4k / 9.1k" },
    ],
  },
  {
    id: "verify",
    timestamp: "03:12",
    shortLabel: "VERIFY E2E",
    stageKind: "VERIFY_COMPONENT",
    badgeText: "48 / 48",
    summaryTitle: "Ephemeral stack + sidecars verified & torn down cleanly",
    logHeaderLeft: "stage=VERIFY_COMPONENT · sidecars=postgres:16,redis:7 · sbx_91a",
    logHeaderRight: "41.2s · S3 archived",
    logLines: [
      "✓ Started Postgres 16 + Redis 7 sidecars + managed api/web processes",
      "✓ Ran pnpm test:e2e → 48 passed, 0 failed across checkout flows",
      "✓ Uploaded Playwright HTML report, traces, and failure-only video to tenant S3",
    ],
    metrics: [
      { label: "Sidecars", value: "PG16 + Redis7" },
      { label: "Duration", value: "41.2s" },
      { label: "Artifacts", value: "S3 encrypted" },
    ],
  },
  {
    id: "gate",
    timestamp: "04:30",
    shortLabel: "CMD GATE",
    stageKind: "COMMAND_GATE",
    badgeText: "0 ERR",
    summaryTitle: "Deterministic build & lint gates passed",
    logHeaderLeft: "stage=COMMAND_GATE · deterministic verification",
    logHeaderRight: "exit=0",
    logLines: [
      "✓ pnpm typecheck (5 workspace packages · 0 errors)",
      "✓ pnpm build (api + web SSR bundles succeeded)",
    ],
    metrics: [
      { label: "Typecheck", value: "0 errors" },
      { label: "Bundles", value: "Green" },
      { label: "Runtime", value: "18.4s" },
    ],
  },
  {
    id: "review",
    timestamp: "04:55",
    shortLabel: "AGENT REVIEW",
    stageKind: "AGENT_REVIEW",
    badgeText: "3 PASS",
    summaryTitle: "Parallel specialist reviewers verified diff",
    logHeaderLeft: "stage=AGENT_REVIEW · 3 concurrent specialist reviewers",
    logHeaderRight: "0 critical findings",
    logLines: [
      "✓ Security Reviewer: PASS (constant-time HMAC webhook check + RLS isolated)",
      "✓ Architecture Reviewer: PASS (clean transaction boundaries in store layer)",
      "✓ Quality Reviewer: PASS (edge-case retry & idempotency tests present)",
    ],
    metrics: [
      { label: "Reviewers", value: "3 parallel" },
      { label: "Findings", value: "0 blocking" },
      { label: "Moderation", value: "Curatable" },
    ],
  },
  {
    id: "human",
    timestamp: "05:24",
    shortLabel: "HUMAN GATE",
    stageKind: "HUMAN_REVIEW",
    badgeText: "READY",
    summaryTitle: "Browser-gated approval with preview & evidence ready",
    logHeaderLeft: "stage=HUMAN_REVIEW · branch=task/142-webhook-idempotency",
    logHeaderRight: "Deep link: /tasks/142#decision",
    logLines: [
      "✓ Plan, PR diff, 48/48 E2E report, and 3 reviewer verdicts attached in cockpit",
      "✓ Live branch preview active for final sign-off before post-merge GH Actions deploy",
      "● Human governance enforced: MCP agents share the deep link, never auto-merge PRs",
    ],
    metrics: [
      { label: "Gate", value: "Browser only" },
      { label: "Preview", value: "Live (28m TTL)" },
      { label: "Deploy", value: "GH Actions" },
    ],
  },
];

export interface PreviewLogEntry {
  readonly at: string;
  readonly service: "web" | "api" | "postgres";
  readonly stream: "stdout" | "stderr";
  readonly line: string;
}

export const HERO_PREVIEW_LOGS: readonly PreviewLogEntry[] = [
  { at: "13:18:02", service: "postgres", stream: "stdout", line: "database system is ready to accept connections on :5432" },
  {
    at: "13:18:04",
    service: "api",
    stream: "stdout",
    line: "listening on 127.0.0.1:3998 (STRIPE_KEY=<REDACTED>)",
  },
  { at: "13:18:05", service: "web", stream: "stdout", line: "vite dev ready in 412ms on :3000" },
  { at: "13:18:19", service: "api", stream: "stdout", line: "GET /api/projects/checkout/board 200 11ms" },
  { at: "13:18:24", service: "web", stream: "stdout", line: "WS /preview/hmr upgraded (signed ticket verified)" },
  { at: "13:18:31", service: "api", stream: "stdout", line: "POST /api/webhooks/stripe 200 38ms (idempotent)" },
];

export const INBOUND_MCP_TOOLS: readonly string[] = [
  "register_project",
  "create_task",
  "get_task_status",
  "steer_task",
  "run_ephemeral_e2e",
  "start_preview",
  "tail_preview_logs",
  "get_action_links",
];

export interface SecurityStep {
  readonly step: string;
  readonly title: string;
  readonly detail: string;
  readonly artifact: string;
}

export const SECURITY_STEPS: readonly SecurityStep[] = [
  {
    step: "1 · Container Sandbox",
    title: "HS256 Run JWT Only",
    detail:
      "Worker containers start with short-lived, task-scoped JWTs tied to one run ID and branch—never raw API or GitHub credentials.",
    artifact: "0 raw secrets in env",
  },
  {
    step: "2 · Control-Plane Proxies",
    title: "Git, LLM & MCP Mediation",
    detail:
      "/proxy/git locks pushes to the task branch, /proxy/llm meters token cost, and /proxy/mcp enforces stage and tool globs.",
    artifact: "/proxy/{git,llm,mcp}",
  },
  {
    step: "3 · Tenant Encryption",
    title: "AES-256-GCM + Postgres RLS",
    detail:
      "Per-organization DEKs decrypt secrets strictly at upstream egress, enforced with PostgreSQL Row-Level Security and log redaction.",
    artifact: "FORCE ROW LEVEL SECURITY",
  },
  {
    step: "4 · Human Governance",
    title: "Browser-Gated Approvals",
    detail:
      "Secret vault entry (#secrets), GitHub App installation (#github-app), and PR merges (#decision) stay browser-only via deep links.",
    artifact: "Never auto-merged by MCP",
  },
];

export const QUICKSTART_COMMANDS: ReadonlyArray<{ readonly label: string; readonly note: string; readonly command: string }> = [
  {
    label: "Demo with scripted fakes",
    note: "Zero API keys required — explore board & flows locally",
    command: "./start-sdlc.sh --fakes --seed",
  },
  {
    label: "Full local Docker stack",
    note: "Postgres, runtime container, API control plane & Web UI",
    command: "./start-sdlc.sh",
  },
  {
    label: "Deploy to AWS ECS Fargate",
    note: "Included Terraform for VPC, RDS, EFS, S3 & ALB",
    command: "./scripts/aws-deploy.sh",
  },
];
