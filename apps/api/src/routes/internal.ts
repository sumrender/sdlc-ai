import { Hono } from "hono";
import {
  createInternalGitProxyRouter,
  parseGitReceivePackRefs,
  type GitRefUpdate,
  type InternalGitProxyDeps,
  type ProjectGitTarget,
} from "./internal/git-proxy.js";
import {
  createInternalLlmProxyRouter,
  resolveConfiguredLlmProvider,
  type DefaultLlmEnvKeys,
  type InternalLlmProxyDeps,
  type LlmAuthScheme,
  type ResolvedLlmProvider,
  type UnattributedProxyUsage,
} from "./internal/llm-proxy.js";
import {
  createInternalMcpProxyRouter,
  type InternalMcpProxyDeps,
} from "./internal/mcp-proxy.js";
import {
  createInternalRunsRouter,
  type InternalRunsDeps,
  type RecordArtifactInput,
} from "./internal/runs.js";
import {
  createInternalSandboxesRouter,
  type InternalSandboxDeps,
  type InternalSandboxesDeps,
} from "./internal/sandboxes.js";
import { attachInternalErrorHandler } from "./internal/shared.js";

export {
  createInternalGitProxyRouter,
  createInternalLlmProxyRouter,
  createInternalMcpProxyRouter,
  createInternalRunsRouter,
  createInternalSandboxesRouter,
  parseGitReceivePackRefs,
  resolveConfiguredLlmProvider,
};

export type {
  DefaultLlmEnvKeys,
  GitRefUpdate,
  InternalGitProxyDeps,
  InternalLlmProxyDeps,
  InternalMcpProxyDeps,
  InternalRunsDeps,
  InternalSandboxDeps,
  InternalSandboxesDeps,
  LlmAuthScheme,
  ProjectGitTarget,
  RecordArtifactInput,
  ResolvedLlmProvider,
  UnattributedProxyUsage,
};

export type InternalRouterDeps = InternalRunsDeps &
  InternalGitProxyDeps &
  InternalLlmProxyDeps &
  InternalMcpProxyDeps &
  InternalSandboxesDeps;

export function createInternalRouter(deps: InternalRouterDeps): Hono {
  const router = new Hono();
  attachInternalErrorHandler(router);

  router.route("/", createInternalRunsRouter(deps));
  router.route("/", createInternalGitProxyRouter(deps));
  router.route("/", createInternalLlmProxyRouter(deps));
  router.route("/", createInternalMcpProxyRouter(deps));
  router.route("/", createInternalSandboxesRouter(deps));

  return router;
}
