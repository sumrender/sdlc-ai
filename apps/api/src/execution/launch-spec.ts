import { resolveSecretRefsOrThrow } from "@sdlc-ai/shared";
import { SandboxError } from "../errors.js";
import type { LaunchRunRequest, ResourceLimits } from "../ports.js";

/**
 * Pure, backend-agnostic preparation of a launch request.
 *
 * Both `LocalDockerExecutor` and `EcsExecutor` build their backend-specific
 * payloads from this single source of truth so identifier validation, sidecar
 * uniqueness, secret resolution and the minimal worker env can never drift
 * between local Docker and AWS Fargate.
 */

export const VALID_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}[A-Za-z0-9])?$/;
export const VALID_SIDECAR_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?$/;

export function assertValidIdentifier(value: string, label: string, pattern?: RegExp): void {
  if (!value || /[\s\0]/.test(value) || value.startsWith("-")) {
    throw new SandboxError(`Invalid ${label} "${value}"`);
  }
  if (pattern && !pattern.test(value)) {
    throw new SandboxError(`Invalid ${label} "${value}"`);
  }
}

export function assertValidImage(image: string, label: string): void {
  if (!image || /[\s\0]/.test(image) || image.startsWith("-")) {
    throw new SandboxError(`Invalid ${label} "${image}"`);
  }
}

export interface PreparedSidecar {
  name: string;
  image: string;
  command: string[] | undefined;
  ports: number[];
  /** Sidecar env with every `${{ secrets.* }}` reference resolved. */
  env: Record<string, string>;
}

export interface PreparedLaunchSpec {
  orgId: string;
  runId: string;
  taskId: string;
  projectSlug: string;
  image: string;
  resources: ResourceLimits;
  sidecars: PreparedSidecar[];
  /**
   * The only environment handed to the worker. `req.env` is intentionally
   * excluded: it still contains `${{ secrets.* }}` templates that
   * `worker-agent` resolves in-process.
   */
  workerEnv: Record<string, string>;
}

export function prepareLaunchSpec(
  req: LaunchRunRequest,
  extraWorkerEnv: Record<string, string> = {},
): PreparedLaunchSpec {
  assertValidIdentifier(req.orgId, "orgId", VALID_SLUG_RE);
  assertValidIdentifier(req.runId, "runId");
  assertValidIdentifier(req.taskId, "taskId");
  assertValidIdentifier(req.projectSlug, "projectSlug", VALID_SLUG_RE);
  assertValidImage(req.image, "worker image");

  const seenSidecars = new Set<string>();
  const sidecars: PreparedSidecar[] = req.sidecars.map((sidecar) => {
    assertValidIdentifier(sidecar.name, "sidecar name", VALID_SIDECAR_NAME_RE);
    assertValidImage(sidecar.image, `sidecar "${sidecar.name}" image`);
    if (seenSidecars.has(sidecar.name)) {
      throw new SandboxError(`Duplicate sidecar name "${sidecar.name}"`);
    }
    seenSidecars.add(sidecar.name);
    const { resolved } = resolveSecretRefsOrThrow(sidecar.env, req.resolvedSecrets);
    return {
      name: sidecar.name,
      image: sidecar.image,
      command: sidecar.command ? [...sidecar.command] : undefined,
      ports: [...sidecar.ports],
      env: resolved,
    };
  });

  const sandboxEnv: Record<string, string> = req.sandbox
    ? (() => {
        assertValidIdentifier(req.sandbox.sandboxId, "sandboxId");
        return {
          SDLC_SANDBOX_ID: req.sandbox.sandboxId,
          SDLC_SANDBOX_SPEC_URL: req.sandbox.sandboxSpecUrl,
          SDLC_SANDBOX_TOKEN: req.sandbox.sandboxToken,
        };
      })()
    : {
        SDLC_RUN_SPEC_URL: req.runSpecUrl,
        SDLC_RUN_TOKEN: req.runToken,
      };

  return {
    orgId: req.orgId,
    runId: req.runId,
    taskId: req.taskId,
    projectSlug: req.projectSlug,
    image: req.image,
    resources: { ...req.resources },
    sidecars,
    workerEnv: {
      ...sandboxEnv,
      ...extraWorkerEnv,
    },
  };
}
