export const GITHUB_REPO_URL = "https://github.com/sumrender/sdlc-ai";
export const DEMO_VIDEO_URL = "https://drive.google.com/file/d/1M68KbXx7560ukndh5eSSoWD7BRFZ_DbY/view";
export const DEFAULT_MCP_URL = "https://sdlc.sumrender.in/mcp";
export const DEFAULT_SIGN_IN_URL = "https://sdlc.sumrender.in/login";

export interface NavItem {
  readonly label: string;
  readonly href: string;
}

export const SITE_NAV_ITEMS: readonly NavItem[] = [
  { label: "Product", href: "#product" },
  { label: "Try MCP", href: "#try-mcp" },
  { label: "MCP", href: "#mcp" },
  { label: "Security", href: "#security" },
  { label: "Pricing", href: "#pricing" },
];

export interface HeroStageEvidence {
  readonly id: string;
  readonly shortLabel: string;
  readonly stageKind: string;
  readonly statusLabel: string;
  readonly statusTone: "success" | "info" | "warning";
  readonly summaryTitle: string;
  readonly summaryBody: string;
  readonly artifacts: readonly string[];
  readonly metadata: ReadonlyArray<{ readonly label: string; readonly value: string }>;
}

export const HERO_PIPELINE_STAGES: readonly HeroStageEvidence[] = [
  {
    id: "planning",
    shortLabel: "PLANNING",
    stageKind: "PLANNING",
    statusLabel: "Completed",
    statusTone: "success",
    summaryTitle: "Plan written & single clarifying question answered",
    summaryBody:
      "Planner read repo instructions, mapped impacted monorepo components, asked one scoped question, and produced a 6-step plan.",
    artifacts: ["plan.md · 6 steps", "question-1 · answered"],
    metadata: [
      { label: "Agent", value: "Planner" },
      { label: "Tokens", value: "14,280 in / 1,940 out" },
      { label: "Gate", value: "Plan approved" },
    ],
  },
  {
    id: "development",
    shortLabel: "DEV",
    stageKind: "DEVELOPMENT",
    statusLabel: "Completed",
    statusTone: "success",
    summaryTitle: "Branch created, checks passed, PR #42 opened",
    summaryBody:
      "Developer coded inside an isolated container with zero raw secrets and pushed via the branch-locked Git proxy.",
    artifacts: ["task/42-billing-sync", "PR #42 · +318 -42"],
    metadata: [
      { label: "Check loops", value: "1 / 2 used" },
      { label: "Git proxy", value: "Branch-locked" },
      { label: "Tokens", value: "62,410 in / 9,120 out" },
    ],
  },
  {
    id: "verify",
    shortLabel: "E2E",
    stageKind: "VERIFY_COMPONENT",
    statusLabel: "14 / 14 passed",
    statusTone: "success",
    summaryTitle: "Ephemeral stack booted, Playwright E2E passed & tore down",
    summaryBody:
      "Booted Postgres sidecar + web/api processes from scratch, ran Playwright E2E with video trace, then cleaned up without touching staging.",
    artifacts: ["playwright-report/index.html", "billing-sync.webm", "coverage-spec · generated"],
    metadata: [
      { label: "Environment", value: "Ephemeral sandbox" },
      { label: "Duration", value: "41.2s" },
      { label: "Artifacts", value: "3 stored" },
    ],
  },
  {
    id: "review",
    shortLabel: "REVIEW",
    stageKind: "AGENT_REVIEW",
    statusLabel: "4 verdicts",
    statusTone: "info",
    summaryTitle: "Parallel specialist reviewers returned structured verdicts",
    summaryBody:
      "Security, Architecture, Backend, and Frontend reviewers ran concurrently against the diff. Findings can be curated inline before merge.",
    artifacts: ["security: PASS", "architecture: PASS", "backend: 1 MEDIUM", "frontend: PASS"],
    metadata: [
      { label: "Concurrency", value: "4 parallel runs" },
      { label: "Critical/High", value: "0 findings" },
      { label: "Moderation", value: "Curatable inline" },
    ],
  },
  {
    id: "human",
    shortLabel: "HUMAN",
    stageKind: "HUMAN_REVIEW",
    statusLabel: "Waiting approval",
    statusTone: "warning",
    summaryTitle: "All proof attached on one screen — live preview ready",
    summaryBody:
      "Inspect plan, diff, E2E video, 4 reviewer verdicts, and test the live branch preview before clicking Approve & Merge.",
    artifacts: ["preview · live (28m left)", "Approve & Merge", "Send back to Dev"],
    metadata: [
      { label: "Preview", value: "autoStartOnHumanReview" },
      { label: "Gate", value: "Human only" },
      { label: "Control", value: "Pause / Resume / Steer" },
    ],
  },
  {
    id: "deploy",
    shortLabel: "GH ACTIONS",
    stageKind: "DEPLOY",
    statusLabel: "Polling workflow",
    statusTone: "info",
    summaryTitle: "Merged to main — polling repository GitHub Actions deploy",
    summaryBody:
      "Tracks your repo's existing GitHub Actions deploy workflow until release completes—no brittle per-cloud deploy plugins.",
    artifacts: ["deploy-production.yml", "sha 8f3a1c9 · success"],
    metadata: [
      { label: "Mode", value: "GitHub Actions poll" },
      { label: "Branch", value: "main" },
      { label: "Source", value: "GitHub Checks API" },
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
  { at: "13:18:04", service: "api", stream: "stdout", line: "applied 14 migrations · listening on http://127.0.0.1:3998" },
  { at: "13:18:05", service: "web", stream: "stdout", line: "vite dev ready in 412ms · listening on http://127.0.0.1:3000" },
  { at: "13:18:19", service: "api", stream: "stdout", line: "GET /api/projects/acme-billing/board 200 11ms" },
  { at: "13:18:24", service: "web", stream: "stdout", line: "WS /preview/hmr upgraded (ticket verified)" },
  { at: "13:18:31", service: "api", stream: "stdout", line: "POST /api/billing/sync 200 38ms (branch task/42-billing-sync)" },
];

export const OUTBOUND_MCP_SNIPPET = `{
  "agent": {
    "mcpServers": [
      {
        "id": "linear-issues",
        "type": "remote",
        "url": "https://mcp.linear.app/mcp",
        "apiKeySecret": "\${{ secrets.LINEAR_MCP_KEY }}",
        "stages": ["PLANNING", "DEVELOPMENT"],
        "allowedTools": ["get_issue", "search_*"]
      }
    ]
  }
}`;

export function buildInboundMcpSnippet(mcpUrl: string = DEFAULT_MCP_URL): string {
  return JSON.stringify(
    {
      mcpServers: {
        "sdlc-ai": {
          type: "http",
          url: mcpUrl,
        },
      },
    },
    null,
    2,
  );
}

export const INBOUND_MCP_SNIPPET = buildInboundMcpSnippet();

export interface CorePillar {
  readonly title: string;
  readonly badge: string;
  readonly summary: string;
  readonly tags: readonly string[];
}

export const CORE_PILLARS: readonly CorePillar[] = [
  {
    title: "Autonomous Software Factory",
    badge: "Shipped",
    summary:
      "Compose linear pipelines from Planning, Development, Verification, Parallel AI Reviews, and Human Approval—with live Pause/Resume/Steer controls and post-merge GitHub Actions deploy polling.",
    tags: ["Zero .sdlc/ repo files", "Pause & Steer over SSE", "GitHub Actions deploy poll"],
  },
  {
    title: "Ephemeral E2E Environments",
    badge: "Shipped",
    summary:
      "Spin up your entire multi-service architecture and Postgres/Redis sidecars from scratch, run Playwright or custom E2E suites (plus auto-written coverage specs on miss), capture videos, and tear down cleanly without polluting staging.",
    tags: ["Clean per-run stacks", "Playwright video & HTML", "Auto TEST_WRITER on miss"],
  },
  {
    title: "Full-Stack Branch Previews",
    badge: "Shipped",
    summary:
      "Launch live HTTP and WebSocket previews for any feature branch with signed-ticket cookie auth, configurable TTL auto-reap, live per-service SSE logs, and one-click promotion to your project's Main Preview URL.",
    tags: ["Signed session proxy", "Main Preview pinning", "Live multi-service logs"],
  },
  {
    title: "Universal Sandbox Runtime",
    badge: "Shipped",
    summary:
      "Run any stock Linux Docker image using read-only Alpine runtime injection and cached mise toolchains, with full parity between local Docker Desktop and AWS ECS Fargate via included Terraform.",
    tags: ["Any Linux base image", "mise + EFS/volume cache", "Docker & AWS Fargate"],
  },
];

export const INBOUND_MCP_TOOLS: readonly string[] = [
  "register_project",
  "create_task",
  "get_task_status",
  "steer_task",
  "run_ephemeral_e2e",
  "start_preview",
  "tail_preview_logs",
  "promote_preview",
];

export interface PricingTier {
  readonly name: string;
  readonly subtitle: string;
  readonly price: string;
  readonly badge: string;
  readonly badgeTone: "success" | "info" | "outline";
  readonly features: readonly string[];
}

export const PRICING_TIERS: readonly PricingTier[] = [
  {
    name: "Self-Hosted",
    subtitle: "Open Core",
    price: "Free",
    badge: "Available now",
    badgeTone: "success",
    features: [
      "Single-tenant factory & ephemeral E2E",
      "Branch previews & Main Preview pin",
      "Outbound MCP proxy + local stdio",
      "Local Docker & AWS Fargate Terraform",
    ],
  },
  {
    name: "Hobby",
    subtitle: "Managed Cloud",
    price: "Free",
    badge: "Roadmap",
    badgeTone: "info",
    features: [
      "1–2 concurrent sandboxes",
      "30m ephemeral preview TTL",
      "Hosted inbound MCP access",
      "Zero-markup BYOK LLM keys",
    ],
  },
  {
    name: "Pro",
    subtitle: "Managed Cloud",
    price: "~$29/mo",
    badge: "Roadmap",
    badgeTone: "info",
    features: [
      "5 concurrent sandboxes",
      "Warm pools & fast image caches",
      "Main Preview pinning & longer TTLs",
      "Included compute + usage overage",
    ],
  },
  {
    name: "Team & BYOC",
    subtitle: "Managed Cloud",
    price: "~$79/seat/mo",
    badge: "Roadmap",
    badgeTone: "outline",
    features: [
      "15+ concurrent sandboxes",
      "Org RBAC & token/compute budgets",
      "Shareable stakeholder preview links",
      "Optional BYOC in your AWS VPC",
    ],
  },
];

export const QUICKSTART_COMMANDS: ReadonlyArray<{ readonly label: string; readonly note: string; readonly command: string }> = [
  {
    label: "Fast Demo Mode",
    note: "Scripted fakes + seeded board — zero API keys",
    command: "./start-sdlc.sh --fakes --seed",
  },
  {
    label: "Live Local Docker",
    note: "Postgres + runtime image + API + Web UI",
    command: "./start-sdlc.sh",
  },
  {
    label: "AWS ECS Fargate",
    note: "Terraform cluster with EFS, S3 & RDS",
    command: "./scripts/aws-deploy.sh",
  },
];
