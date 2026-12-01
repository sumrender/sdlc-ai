import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SandboxImageStatus } from "@sdlc-ai/shared";
import { runProcess } from "./process.js";

/**
 * `pnpm sandbox:build` stamps `RUNTIME_IMAGE` (`sdlc-ai-runtime:local`) with the
 * sha256 of `Dockerfile.runtime + "\n---\n" + bootstrap.sh` (see `sandbox/build.mjs`)
 * and `sdlc.runtime="true"` from `Dockerfile.runtime`.
 */
export const DOCKERFILE_SHA_LABEL = "sdlc.dockerfile-sha";
export const RUNTIME_LABEL = "sdlc.runtime";

const OK: SandboxImageStatus = { ok: true, warning: null };

interface RuntimeFiles {
  dockerfile: string;
  bootstrap: string;
}

/** Walks up from this module (or `startDir`) to locate `sandbox/Dockerfile.runtime` and `sandbox/bootstrap.sh`. */
function findRuntimeFiles(startDir?: string): RuntimeFiles | null {
  let dir = startDir ?? path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const dockerfile = path.join(dir, "sandbox", "Dockerfile.runtime");
    const bootstrap = path.join(dir, "sandbox", "bootstrap.sh");
    if (fs.existsSync(dockerfile) && fs.existsSync(bootstrap)) {
      return { dockerfile, bootstrap };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** sha256 of `Dockerfile.runtime + "\n---\n" + bootstrap.sh` on disk ("unknown" when unreadable). */
export function getRuntimeStamp(startDir?: string): string {
  const files = findRuntimeFiles(startDir);
  if (!files) return "unknown";
  try {
    return createHash("sha256")
      .update(fs.readFileSync(files.dockerfile))
      .update("\n---\n")
      .update(fs.readFileSync(files.bootstrap))
      .digest("hex");
  } catch {
    return "unknown";
  }
}

export async function checkRuntimeImage(
  image: string,
  dockerBin: string,
  execProcess: typeof runProcess = runProcess,
  options?: { startDir?: string },
): Promise<SandboxImageStatus> {
  const files = findRuntimeFiles(options?.startDir);
  const expected = files ? getRuntimeStamp(options?.startDir) : null;
  const format = `{{index .Config.Labels "${DOCKERFILE_SHA_LABEL}"}}|{{index .Config.Labels "${RUNTIME_LABEL}"}}`;

  let stdout: string;
  let exitCode: number;
  try {
    const result = await execProcess(dockerBin, ["image", "inspect", "--format", format, image]);
    stdout = result.stdout;
    exitCode = result.exitCode;
  } catch (e) {
    if (!files) return OK;
    return {
      ok: false,
      warning: `could not run \`${dockerBin} image inspect ${image}\`: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  if (exitCode !== 0) {
    if (!files) return OK;
    return { ok: false, warning: `SDLC runtime image ${image} is not present locally. Run \`pnpm sandbox:build\`.` };
  }

  const [rawStamp = "", rawRuntime = ""] = stdout.trim().split("|");
  const stamp = rawStamp.trim();
  const runtimeLabel = rawRuntime.trim();

  if (runtimeLabel !== "true") {
    return {
      ok: false,
      warning: `SDLC runtime image ${image} is missing label ${RUNTIME_LABEL}="true". Run \`pnpm sandbox:build\`.`,
    };
  }

  if (expected !== null && expected !== "unknown" && stamp !== expected) {
    const cause =
      stamp === "" || stamp === "<no value>"
        ? "it carries no build stamp, so it predates or bypassed `pnpm sandbox:build`"
        : `it was built from a different sandbox/Dockerfile.runtime or sandbox/bootstrap.sh (image ${stamp.slice(0, 12)}, on disk ${expected.slice(0, 12)})`;
    return {
      ok: false,
      warning: `SDLC runtime image ${image} is stale: ${cause}. Run \`pnpm sandbox:build\`.`,
    };
  }

  return OK;
}
