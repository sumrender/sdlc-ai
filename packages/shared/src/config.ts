import { z } from "zod";
import { matchesCheckFilter, matchesCheckPattern } from "./check-filter";
import { sha256Hex, stableStringify } from "./hash";
import {
  SecretMetaSchema,
  SecretNameSchema,
  SecretsWriteMapSchema,
  extractSecretRefs,
  redactSecrets,
  resolveEnvTemplate,
  resolveSecretRefs,
  resolveSecretRefsOrThrow,
  type ResolveSecretsResult,
  type SecretLookup,
  type SecretMeta,
  type SecretName,
  type SecretsWriteMap,
} from "./secrets";

export {
  SecretMetaSchema,
  SecretNameSchema,
  SecretsWriteMapSchema,
  extractSecretRefs,
  matchesCheckFilter,
  matchesCheckPattern,
  redactSecrets,
  resolveEnvTemplate,
  resolveSecretRefs,
  resolveSecretRefsOrThrow,
  sha256Hex,
  stableStringify,
  type ResolveSecretsResult,
  type SecretLookup,
  type SecretMeta,
  type SecretName,
  type SecretsWriteMap,
};

export const SlugSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be lowercase kebab-case")
  .min(1)
  .max(64);
export type Slug = z.infer<typeof SlugSchema>;

export const ProjectSlugSchema = SlugSchema.refine((s) => s !== "new", 'slug "new" is reserved');
export type ProjectSlug = z.infer<typeof ProjectSlugSchema>;

export function slugifyProject(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!base) return "project";
  return base === "new" ? "project-new" : base;
}

export const RESERVED_ORG_SLUGS = new Set([
  "new",
  "api",
  "auth",
  "admin",
  "settings",
  "mcp",
  "internal",
  "login",
  "invite",
]);

export const OrgSlugSchema = z
  .string()
  .min(2)
  .max(48)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be lowercase kebab-case")
  .refine((s) => !RESERVED_ORG_SLUGS.has(s), "organization slug is reserved");
export type OrgSlug = z.infer<typeof OrgSlugSchema>;

export function slugifyOrg(input: string): string {
  const base = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  if (!base) return "org";
  if (base.length < 2 || RESERVED_ORG_SLUGS.has(base)) {
    return `org-${base}`;
  }
  return base;
}

export const RepositorySchema = z.object({
  owner: z.string().trim().min(1),
  repo: z.string().trim().min(1),
  defaultBranch: z.string().trim().min(1).default("main"),
});
export type Repository = z.infer<typeof RepositorySchema>;

export const DEFAULT_MAX_CONCURRENT_TASKS = 3;
export const MAX_CONCURRENT_TASKS_LIMIT = 20;
export const MaxConcurrentTasksSchema = z.number().int().min(1).max(MAX_CONCURRENT_TASKS_LIMIT);
export type MaxConcurrentTasks = z.infer<typeof MaxConcurrentTasksSchema>;

export const PREVIEW_BRIDGE_PORT = 18080;
export const DEFAULT_PREVIEW_TTL_MINUTES = 30;
export const MIN_PREVIEW_TTL_MINUTES = 5;
export const MAX_PREVIEW_TTL_MINUTES = 240;

// ---- ProjectConfigV3 --------------------------------------------------------

export const CommandSpecSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  cwd: z.string().optional(),
  env: z.record(z.string()).optional(),
  timeoutSec: z.number().int().positive().optional(),
  optional: z.boolean().optional(),
  allowDirtyWorktree: z.boolean().optional(),
});
export type CommandSpec = z.infer<typeof CommandSpecSchema>;

export const ContainerImageSchema = z
  .string()
  .trim()
  .min(1, "Container image must not be empty")
  .refine((val) => !/[\s\0]/.test(val) && !val.startsWith("-"), "Invalid container image name");

export const SidecarSchema = z.object({
  name: SlugSchema,
  image: ContainerImageSchema,
  ports: z.array(z.number().int().min(1).max(65535)).min(1),
  env: z.record(z.string()).default({}),
  command: z.array(z.string()).optional(),
  readyCmd: z.string().optional(),
  readyTimeoutSec: z.number().int().positive().default(60),
});
export type Sidecar = z.infer<typeof SidecarSchema>;

export const HttpUrlSchema = z
  .string()
  .url()
  .refine((val) => {
    try {
      const protocol = new URL(val).protocol;
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "URL must use http or https protocol");

export function validateRelativeRepoPath(rawPath: string, allowDot = false): string | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return "path must not be empty";
  if (trimmed.includes("\0")) return `path "${rawPath}" must not contain null bytes`;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed)) {
    return `path "${rawPath}" must be relative (no leading slash or drive letter)`;
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((s) => s === "..")) {
    return `path "${rawPath}" must not contain ".." traversal`;
  }
  const normalized = segments.filter((s) => s !== "" && s !== ".").join("/");
  if (!normalized && !allowDot) {
    return `path "${rawPath}" must resolve to a non-empty relative path`;
  }
  return null;
}

const relativeDirSchema = (allowDot: boolean) =>
  z.string().superRefine((val, ctx) => {
    const err = validateRelativeRepoPath(val, allowDot);
    if (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: err });
    }
  });

export const ProcessSpecSchema = z
  .object({
    name: z.string().min(1),
    command: z.string().min(1),
    cwd: z.string().optional(),
    env: z.record(z.string()).optional(),
    readyUrl: HttpUrlSchema.optional(),
    readyCmd: z.string().optional(),
    readyTimeoutSec: z.number().int().positive().default(60),
  })
  .superRefine((val, ctx) => {
    const hasUrl = Boolean(val.readyUrl);
    const hasCmd = Boolean(val.readyCmd && val.readyCmd.trim().length > 0);
    if (!hasUrl && !hasCmd) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Process must specify at least one of readyUrl or non-blank readyCmd",
        path: ["readyUrl"],
      });
    }
  });
export type ProcessSpec = z.infer<typeof ProcessSpecSchema>;

export const VerifyCoverageSchema = z.object({
  enabled: z.boolean().default(false),
  writeTestsOnMiss: z.boolean().default(false),
  testDir: relativeDirSchema(true),
  maxRejectLoops: z.number().int().min(0).default(1),
});
export type VerifyCoverage = z.infer<typeof VerifyCoverageSchema>;

export const VERIFY_CAPTURE_MODES = ["off", "retain-on-failure", "on"] as const;
export const VerifyCaptureModeSchema = z.enum(VERIFY_CAPTURE_MODES);
export type VerifyCaptureMode = z.infer<typeof VerifyCaptureModeSchema>;

export const VerifyCaptureConfigSchema = z.object({
  video: VerifyCaptureModeSchema.default("retain-on-failure"),
  trace: VerifyCaptureModeSchema.default("retain-on-failure"),
  htmlReport: z.boolean().default(true),
});
export type VerifyCaptureConfig = z.infer<typeof VerifyCaptureConfigSchema>;
export type VerifyCaptureConfigInput = z.input<typeof VerifyCaptureConfigSchema>;

export const VerifyConfigSchema = z.object({
  runner: z.enum(["playwright", "generic"]).default("generic"),
  prepare: z.array(CommandSpecSchema).default([]),
  processes: z.array(ProcessSpecSchema).default([]),
  tests: z.array(CommandSpecSchema).min(1),
  artifactsDir: relativeDirSchema(false).optional(),
  coverage: VerifyCoverageSchema.optional(),
  capture: VerifyCaptureConfigSchema.optional(),
  includeDependencySetup: z.boolean().default(true),
  setupComponents: z.array(SlugSchema).optional(),
});
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;

export const PreviewExposeSchema = z.object({
  port: z.number().int().min(1).max(65535),
  path: z
    .string()
    .min(1)
    .default("/")
    .refine(
      (p) => p.startsWith("/") && !p.startsWith("//") && !p.includes("\\") && !/[\x00-\x1f\x7f]/.test(p),
      'preview.expose.path must be a safe relative path starting with "/"',
    ),
  rewriteHost: z.boolean().default(true),
});
export type PreviewExpose = z.infer<typeof PreviewExposeSchema>;

export const PreviewConfigSchema = z.object({
  enabled: z.boolean().default(true),
  componentId: SlugSchema.optional(),
  setupComponents: z.array(SlugSchema).optional(),
  prepare: z.array(CommandSpecSchema).default([]),
  processes: z.array(ProcessSpecSchema).min(1),
  expose: PreviewExposeSchema,
  ttlMinutes: z
    .number()
    .int()
    .min(MIN_PREVIEW_TTL_MINUTES)
    .max(MAX_PREVIEW_TTL_MINUTES)
    .default(DEFAULT_PREVIEW_TTL_MINUTES),
  autoStartOnHumanReview: z.boolean().default(false),
});
export type PreviewConfig = z.infer<typeof PreviewConfigSchema>;

export const EnvFileSpecSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});
export type EnvFileSpec = z.infer<typeof EnvFileSpecSchema>;

export const IntegrationSpecSchema = z.object({
  name: z.string().min(1),
  notes: z.string(),
});
export type IntegrationSpec = z.infer<typeof IntegrationSpecSchema>;

export const ComponentSchema = z.object({
  id: SlugSchema,
  name: z.string().min(1),
  dir: relativeDirSchema(true).default("."),
  paths: z.array(z.string().min(1)).default(["**/*"]),
  testPaths: z.array(z.string().min(1)).optional(),
  dependsOn: z.array(SlugSchema).default([]),
  setup: z.array(CommandSpecSchema).default([]),
  checks: z.array(CommandSpecSchema).default([]),
  unitTests: z.array(CommandSpecSchema).default([]),
  envFiles: z.array(EnvFileSpecSchema).default([]),
  integrations: z.array(IntegrationSpecSchema).default([]),
  verify: VerifyConfigSchema.optional(),
});
export type Component = z.infer<typeof ComponentSchema>;

export const ReviewerPresetSchema = z.enum(["frontend", "backend", "security", "general"]);
export type ReviewerPreset = z.infer<typeof ReviewerPresetSchema>;

export const ReviewerConfigSchema = z.object({
  id: SlugSchema,
  name: z.string().min(1),
  preset: ReviewerPresetSchema.optional(),
  checklist: z.array(z.string().min(1)).min(1),
  appliesTo: z.union([z.literal("all"), z.array(SlugSchema).min(1)]).default("all"),
});
export type ReviewerConfig = z.infer<typeof ReviewerConfigSchema>;

export const StageConfigSchema = z.discriminatedUnion("kind", [
  z.object({
    id: SlugSchema,
    name: z.string().min(1),
    kind: z.literal("PLANNING"),
    requireApproval: z.boolean().default(true),
  }),
  z.object({
    id: SlugSchema,
    name: z.string().min(1),
    kind: z.literal("DEVELOPMENT"),
    maxCheckFixLoops: z.number().int().min(0).default(2),
  }),
  z.object({
    id: SlugSchema,
    name: z.string().min(1),
    kind: z.literal("VERIFY_COMPONENT"),
    componentId: SlugSchema,
    onFailure: z.enum(["reject_to_dev", "fail"]).default("reject_to_dev"),
    maxRejectLoops: z.number().int().min(0).default(1),
  }),
  z.object({
    id: SlugSchema,
    name: z.string().min(1),
    kind: z.literal("COMMAND_GATE"),
    commands: z.array(CommandSpecSchema).min(1),
    onFailure: z.enum(["reject_to_dev", "fail"]).default("reject_to_dev"),
    maxRejectLoops: z.number().int().min(0).default(1),
  }),
  z.object({
    id: SlugSchema,
    name: z.string().min(1),
    kind: z.literal("GITHUB_CHECKS"),
    include: z.array(z.string().min(1)).default([]),
    exclude: z.array(z.string().min(1)).default([]),
    requireAtLeastOne: z.boolean().default(false),
    waitForAppearanceSec: z.number().int().min(0).max(600).default(30),
    timeoutSec: z.number().int().min(30).max(7200).default(900),
    onFailure: z.enum(["reject_to_dev", "fail"]).default("reject_to_dev"),
    maxRejectLoops: z.number().int().min(0).default(1),
  }),
  z.object({
    id: SlugSchema,
    name: z.string().min(1),
    kind: z.literal("AGENT_REVIEW"),
    reviewerIds: z.array(SlugSchema).min(1),
    onReject: z.enum(["human_review", "reject_to_dev", "fail"]).default("human_review"),
  }),
  z.object({
    id: SlugSchema,
    name: z.string().min(1),
    kind: z.literal("HUMAN_REVIEW"),
    allowMerge: z.boolean().default(true),
  }),
  z.object({
    id: SlugSchema,
    name: z.string().min(1),
    kind: z.literal("DEPLOY"),
    deployTargetIds: z.array(SlugSchema).min(1),
  }),
]);
export type StageConfig = z.infer<typeof StageConfigSchema>;

export const DEPLOY_PROVIDERS = [
  "cloudflare-worker",
  "render",
  "github-actions",
  "http-health",
] as const;
export const DeployProviderSchema = z.enum(DEPLOY_PROVIDERS);
export type DeployProvider = z.infer<typeof DeployProviderSchema>;

export const DeployProviderKindSchema = DeployProviderSchema;
export type DeployProviderKind = DeployProvider;

export const DeployTargetConfigSchema = z.object({
  id: SlugSchema,
  name: z.string().min(1),
  componentId: SlugSchema,
  provider: DeployProviderSchema,
  config: z.record(z.string()).default({}),
});
export type DeployTargetConfig = z.infer<typeof DeployTargetConfigSchema>;

const RESERVED_STAGE_IDS = new Set(["todo", "done"]);

function validateEnvFilePath(filePath: string): string | null {
  const baseErr = validateRelativeRepoPath(filePath, false);
  if (baseErr) {
    return `envFile ${baseErr}`;
  }
  const trimmed = filePath.trim();
  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) {
    return `envFile path "${filePath}" must be a file path, not a directory`;
  }
  const normalized = trimmed
    .split(/[\\/]+/)
    .filter((s) => s !== "" && s !== ".")
    .join("/");
  const lower = normalized.toLowerCase();
  if (lower === ".opencode" || lower.startsWith(".opencode/")) {
    return `envFile path "${filePath}" must not target .opencode/`;
  }
  if (lower === ".git" || lower.startsWith(".git/")) {
    return `envFile path "${filePath}" must not target .git/`;
  }
  return null;
}

function findComponentCycle(components: readonly Component[]): string[] | null {
  const byId = new Map(components.map((c) => [c.id, c]));
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    state.set(id, 1);
    stack.push(id);
    const comp = byId.get(id);
    if (comp) {
      for (const dep of comp.dependsOn) {
        if (!byId.has(dep)) continue;
        const depState = state.get(dep) ?? 0;
        if (depState === 1) {
          const cycleStart = stack.indexOf(dep);
          return [...stack.slice(cycleStart), dep];
        }
        if (depState === 0) {
          const found = visit(dep);
          if (found) return found;
        }
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };

  for (const c of components) {
    if ((state.get(c.id) ?? 0) === 0) {
      const cycle = visit(c.id);
      if (cycle) return cycle;
    }
  }
  return null;
}

const BranchTemplateSchema = z
  .string()
  .min(1)
  .refine((val) => val.includes("{{id}}"), 'branchTemplate must include "{{id}}" so task branches stay unique')
  .refine(
    (val) => !/\s|\.\.|@\{|\/\/|[~^:?*[\]\\]/.test(val) && !val.startsWith("/") && !val.endsWith("/") && !val.startsWith(".") && !val.endsWith(".lock"),
    "branchTemplate must be a valid git branch name template",
  );

const ProviderSecretRefSchema = z
  .string()
  .min(1)
  .refine(
    (val) =>
      SecretNameSchema.safeParse(val).success ||
      /^\$\{\{\s*secrets\.[A-Za-z_][A-Za-z0-9_]{0,63}\s*\}\}$/.test(val.trim()),
    "apiKeySecret must be a secret name or ${{ secrets.NAME }} template",
  );

export const McpStageKindSchema = z.enum(["PLANNING", "DEVELOPMENT", "AGENT_REVIEW", "TEST_WRITER"]);
export type McpStageKind = z.infer<typeof McpStageKindSchema>;

const FORBIDDEN_MCP_HEADER_NAMES = new Set([
  "host",
  "cookie",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "te",
  "trailer",
  "upgrade",
]);

const McpServerBaseFields = {
  id: SlugSchema,
  name: z.string().trim().min(1).max(120).optional(),
  stages: z.array(McpStageKindSchema).min(1).default(["PLANNING", "DEVELOPMENT", "AGENT_REVIEW"]),
  timeoutMs: z.number().int().min(1_000).max(300_000).default(30_000),
  enabled: z.boolean().default(true),
};

export const RemoteMcpServerConfigSchema = z.object({
  ...McpServerBaseFields,
  type: z.literal("remote"),
  url: HttpUrlSchema,
  apiKeySecret: ProviderSecretRefSchema.optional(),
  headers: z
    .record(z.string().min(1), z.string())
    .default({})
    .refine(
      (hdrs) =>
        Object.entries(hdrs).every(
          ([k, v]) =>
            !FORBIDDEN_MCP_HEADER_NAMES.has(k.trim().toLowerCase()) &&
            !/[\r\n\0]/.test(k) &&
            !/[\r\n\0]/.test(v),
        ),
      "MCP server headers must not set hop-by-hop, Host, Cookie, or control characters",
    ),
  allowedTools: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
});
export type RemoteMcpServerConfig = z.infer<typeof RemoteMcpServerConfigSchema>;

export const LocalMcpServerConfigSchema = z.object({
  ...McpServerBaseFields,
  type: z.literal("local"),
  command: z
    .array(
      z
        .string()
        .min(1)
        .refine((arg) => !arg.includes("\0"), "MCP command arguments must not contain NUL bytes"),
    )
    .min(1)
    .max(64),
  cwd: z
    .string()
    .trim()
    .min(1)
    .refine((val) => validateRelativeRepoPath(val, true) === null, "MCP cwd must be a safe repo-relative path")
    .optional(),
  env: z.record(z.string().min(1), z.string()).default({}),
});
export type LocalMcpServerConfig = z.infer<typeof LocalMcpServerConfigSchema>;

export const McpServerConfigSchema = z.discriminatedUnion("type", [
  RemoteMcpServerConfigSchema,
  LocalMcpServerConfigSchema,
]);
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const DEFAULT_RUNTIME_IMAGE = "mcr.microsoft.com/playwright:v1.62.1-noble";

export const ToolchainNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,127}$/,
    "Toolchain name must start with an alphanumeric character and contain only letters, digits, or _ . : / @ -",
  )
  .refine((val) => !val.includes(".."), 'Toolchain name must not contain ".."');
export type ToolchainName = z.infer<typeof ToolchainNameSchema>;

export const ToolchainVersionSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/,
    "Toolchain version must start with an alphanumeric character and contain only letters, digits, or _ . + -",
  )
  .refine((val) => !val.includes(".."), 'Toolchain version must not contain ".."');
export type ToolchainVersion = z.infer<typeof ToolchainVersionSchema>;

export const RequiredBinSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/,
    "Required binary name must start with an alphanumeric character and contain only letters, digits, or _ . + -",
  )
  .refine((val) => !val.includes(".."), 'Required binary name must not contain ".."');
export type RequiredBin = z.infer<typeof RequiredBinSchema>;

export const ProjectConfigV3Schema = z
  .object({
    version: z.literal(3),
    vcs: z
      .object({
        provider: z.literal("github").default("github"),
        createIssueOnTask: z.boolean().default(false),
        branchTemplate: BranchTemplateSchema.default("task/{{id}}-{{slug}}"),
      })
      .default({}),
    runtime: z
      .object({
        image: ContainerImageSchema.default(DEFAULT_RUNTIME_IMAGE),
        toolchains: z.record(ToolchainNameSchema, ToolchainVersionSchema).default({}),
        requireBins: z.array(RequiredBinSchema).default([]),
        resources: z
          .object({
            cpu: z.number().int().min(1).max(16).default(2),
            memoryMb: z.number().int().min(512).max(65536).default(4096),
          })
          .default({}),
        env: z.record(z.string()).default({}),
        globalSetup: z.array(CommandSpecSchema).default([]),
        sidecars: z.array(SidecarSchema).default([]),
      })
      .default({}),
    agent: z
      .object({
        harness: z.literal("opencode").default("opencode"),
        models: z
          .object({
            developer: z.string().min(1).default("opencode/deepseek-v4.1-flash-free"),
            fast: z.string().min(1).default("opencode/deepseek-v4.1-flash-free"),
          })
          .default({}),
        providers: z
          .record(
            z.object({
              baseUrl: HttpUrlSchema.optional(),
              apiKeySecret: ProviderSecretRefSchema.optional(),
            }),
          )
          .default({}),
        mcpServers: z.array(McpServerConfigSchema).max(25).default([]),
        timeoutMin: z
          .object({
            planning: z.number().int().positive().default(15),
            development: z.number().int().positive().default(45),
            review: z.number().int().positive().default(15),
            testWriter: z.number().int().positive().default(20),
          })
          .default({}),
      })
      .default({}),
    components: z.array(ComponentSchema).min(1),
    scope: z
      .object({
        globalPaths: z.array(z.string()).default(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]),
        ignorePaths: z.array(z.string()).default(["**/*.md", "docs/**"]),
      })
      .default({}),
    contextFiles: z.array(z.string()).default(["AGENTS.md", "CLAUDE.md"]),
    reviewers: z.array(ReviewerConfigSchema).default([]),
    pipeline: z.array(StageConfigSchema).min(1),
    deployTargets: z.array(DeployTargetConfigSchema).default([]),
    preview: PreviewConfigSchema.optional(),
  })
  .superRefine((cfg, ctx) => {
    // 1. Unique sidecar names
    const sidecarNames = new Set<string>();
    cfg.runtime.sidecars.forEach((s, i) => {
      if (sidecarNames.has(s.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate sidecar name "${s.name}"`,
          path: ["runtime", "sidecars", i, "name"],
        });
      }
      sidecarNames.add(s.name);
    });

    // 2. Unique component IDs + envFiles path validation
    const componentById = new Map<string, Component>();
    cfg.components.forEach((c, i) => {
      if (componentById.has(c.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate component id "${c.id}"`,
          path: ["components", i, "id"],
        });
      } else {
        componentById.set(c.id, c);
      }
      c.envFiles.forEach((ef, j) => {
        const err = validateEnvFilePath(ef.path);
        if (err) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: err,
            path: ["components", i, "envFiles", j, "path"],
          });
        }
      });
    });

    // 3. Valid dependsOn refs + DAG acyclicity
    cfg.components.forEach((c, i) => {
      c.dependsOn.forEach((dep, j) => {
        if (dep === c.id) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Component "${c.id}" cannot depend on itself`,
            path: ["components", i, "dependsOn", j],
          });
        } else if (!componentById.has(dep)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Component "${c.id}" depends on unknown component "${dep}"`,
            path: ["components", i, "dependsOn", j],
          });
        }
      });

      c.verify?.setupComponents?.forEach((setupCompId, j) => {
        if (!componentById.has(setupCompId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Verify setupComponents for "${c.id}" references unknown component "${setupCompId}"`,
            path: ["components", i, "verify", "setupComponents", j],
          });
        }
      });
    });

    const cycle = findComponentCycle(cfg.components);
    if (cycle) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Component dependency cycle detected: ${cycle.join(" -> ")}`,
        path: ["components"],
      });
    }

    // 4. Unique reviewer IDs + valid appliesTo component refs
    const reviewerIds = new Set<string>();
    cfg.reviewers.forEach((r, i) => {
      if (reviewerIds.has(r.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate reviewer id "${r.id}"`,
          path: ["reviewers", i, "id"],
        });
      }
      reviewerIds.add(r.id);

      if (Array.isArray(r.appliesTo)) {
        r.appliesTo.forEach((compId, j) => {
          if (!componentById.has(compId)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Reviewer "${r.id}" references unknown component "${compId}"`,
              path: ["reviewers", i, "appliesTo", j],
            });
          }
        });
      }
    });

    // 5. Unique deployTarget IDs + valid componentId refs
    const deployTargetIds = new Set<string>();
    cfg.deployTargets.forEach((dt, i) => {
      if (deployTargetIds.has(dt.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate deployTarget id "${dt.id}"`,
          path: ["deployTargets", i, "id"],
        });
      }
      deployTargetIds.add(dt.id);

      if (!componentById.has(dt.componentId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Deploy target "${dt.id}" references unknown component "${dt.componentId}"`,
          path: ["deployTargets", i, "componentId"],
        });
      }
    });

    // 6. Unique MCP server IDs
    const mcpServerIds = new Set<string>();
    cfg.agent.mcpServers.forEach((srv, i) => {
      if (mcpServerIds.has(srv.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate MCP server id "${srv.id}"`,
          path: ["agent", "mcpServers", i, "id"],
        });
      }
      mcpServerIds.add(srv.id);
    });

    // 7. Pipeline stage validations
    const stageIds = new Set<string>();
    let firstDevIndex = -1;
    cfg.pipeline.forEach((s, i) => {
      if (s.kind === "DEVELOPMENT" && firstDevIndex === -1) {
        firstDevIndex = i;
      }
    });

    cfg.pipeline.forEach((stage, i) => {
      if (RESERVED_STAGE_IDS.has(stage.id.toLowerCase())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Stage id "${stage.id}" is reserved`,
          path: ["pipeline", i, "id"],
        });
      }
      if (stageIds.has(stage.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate stage id "${stage.id}"`,
          path: ["pipeline", i, "id"],
        });
      }
      stageIds.add(stage.id);

      if (stage.kind === "VERIFY_COMPONENT") {
        const comp = componentById.get(stage.componentId);
        if (!comp) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `VERIFY_COMPONENT stage "${stage.id}" references unknown component "${stage.componentId}"`,
            path: ["pipeline", i, "componentId"],
          });
        } else if (!comp.verify) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `VERIFY_COMPONENT stage "${stage.id}" targets component "${stage.componentId}" which has no verify config`,
            path: ["pipeline", i, "componentId"],
          });
        }
        if (stage.onFailure === "reject_to_dev" && (firstDevIndex === -1 || firstDevIndex > i)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `VERIFY_COMPONENT stage "${stage.id}" with onFailure "reject_to_dev" requires an earlier DEVELOPMENT stage in the pipeline`,
            path: ["pipeline", i],
          });
        }
      }

      if (stage.kind === "COMMAND_GATE" && stage.onFailure === "reject_to_dev" && (firstDevIndex === -1 || firstDevIndex > i)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `COMMAND_GATE stage "${stage.id}" with onFailure "reject_to_dev" requires an earlier DEVELOPMENT stage in the pipeline`,
          path: ["pipeline", i],
        });
      }

      if (stage.kind === "GITHUB_CHECKS" && stage.onFailure === "reject_to_dev" && (firstDevIndex === -1 || firstDevIndex > i)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `GITHUB_CHECKS stage "${stage.id}" with onFailure "reject_to_dev" requires an earlier DEVELOPMENT stage in the pipeline`,
          path: ["pipeline", i],
        });
      }

      if (stage.kind === "AGENT_REVIEW") {
        stage.reviewerIds.forEach((revId, j) => {
          if (!reviewerIds.has(revId)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `AGENT_REVIEW stage "${stage.id}" references unknown reviewer "${revId}"`,
              path: ["pipeline", i, "reviewerIds", j],
            });
          }
        });
        if (stage.onReject === "reject_to_dev" && (firstDevIndex === -1 || firstDevIndex > i)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `AGENT_REVIEW stage "${stage.id}" with onReject "reject_to_dev" requires an earlier DEVELOPMENT stage in the pipeline`,
            path: ["pipeline", i],
          });
        }
        if (stage.onReject === "human_review" && !cfg.pipeline.some((s, idx) => idx > i && s.kind === "HUMAN_REVIEW")) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `AGENT_REVIEW stage "${stage.id}" with onReject "human_review" requires a later HUMAN_REVIEW stage in the pipeline`,
            path: ["pipeline", i],
          });
        }
      }

      if (stage.kind === "HUMAN_REVIEW" && (firstDevIndex === -1 || firstDevIndex > i)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `HUMAN_REVIEW stage "${stage.id}" requires an earlier DEVELOPMENT stage in the pipeline`,
          path: ["pipeline", i],
        });
      }

      if (stage.kind === "DEPLOY") {
        stage.deployTargetIds.forEach((dtId, j) => {
          if (!deployTargetIds.has(dtId)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `DEPLOY stage "${stage.id}" references unknown deployTarget "${dtId}"`,
              path: ["pipeline", i, "deployTargetIds", j],
            });
          }
        });
      }
    });

    // 8. Preview component references
    if (cfg.preview?.componentId && !componentById.has(cfg.preview.componentId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `preview.componentId references unknown component "${cfg.preview.componentId}"`,
        path: ["preview", "componentId"],
      });
    }
    cfg.preview?.setupComponents?.forEach((compId, j) => {
      if (!componentById.has(compId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `preview.setupComponents references unknown component "${compId}"`,
          path: ["preview", "setupComponents", j],
        });
      }
    });
  });

export type ProjectConfigV3 = z.infer<typeof ProjectConfigV3Schema>;
export type ProjectConfigV3Input = z.input<typeof ProjectConfigV3Schema>;

/** Deterministic SHA-256 of the canonical ProjectConfigV3 JSON. */
export function hashProjectConfig(config: ProjectConfigV3): string {
  return sha256Hex(stableStringify(config));
}
