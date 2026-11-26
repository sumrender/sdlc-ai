import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SandboxImageStatus } from "@sdlc-ai/shared";
import { runProcess } from "./process.js";

/**
 * `pnpm sandbox:build` stamps the image with the sha256 of the Dockerfile it was
 * built from (see sandbox/build.mjs) and `sdlc.compatible="true"` from the Dockerfile.
 * Comparing both turns stale or incompatible images into a visible warning.
 */
export const DOCKERFILE_SHA_LABEL = "sdlc.dockerfile-sha";
export const COMPATIBLE_LABEL = "sdlc.compatible";

const OK: SandboxImageStatus = { ok: true, warning: null };

/** Mirrors sandbox/select-dockerfile.mjs, which the API cannot import (plain JS, outside its tsconfig). */
function dockerfileVariant(): string {
  return process.env.DOCKERFILE ?? (process.platform === "win32" ? "Dockerfile.windows" : "Dockerfile");
}

/** Walks up from this module to the repo checkout. Returns null when running outside one. */
function findDockerfile(): string | null {
  const variant = dockerfileVariant();
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(dir, "sandbox", variant);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** sha256 of the Dockerfile on disk ("unknown" when unreadable). */
export function getImageStamp(): string {
  const dockerfile = findDockerfile();
  if (!dockerfile) return "unknown";
  try {
    return createHash("sha256").update(fs.readFileSync(dockerfile)).digest("hex");
  } catch {
    return "unknown";
  }
}

export async function checkSandboxImage(
  image: string,
  dockerBin: string,
  execProcess: typeof runProcess = runProcess,
): Promise<SandboxImageStatus> {
  const dockerfile = findDockerfile();
  const expected = dockerfile ? getImageStamp() : null;
  const format = `{{index .Config.Labels "${DOCKERFILE_SHA_LABEL}"}}|{{index .Config.Labels "${COMPATIBLE_LABEL}"}}`;

  let stdout: string;
  let exitCode: number;
  try {
    const result = await execProcess(dockerBin, ["image", "inspect", "--format", format, image]);
    stdout = result.stdout;
    exitCode = result.exitCode;
  } catch (e) {
    if (!dockerfile) return OK;
    return {
      ok: false,
      warning: `could not run \`${dockerBin} image inspect ${image}\`: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  if (exitCode !== 0) {
    if (!dockerfile) return OK;
    return { ok: false, warning: `Sandbox image ${image} is not present locally. Run \`pnpm sandbox:build\`.` };
  }

  const [rawStamp = "", rawCompatible = ""] = stdout.trim().split("|");
  const stamp = rawStamp.trim();
  const compatible = rawCompatible.trim();

  if (compatible !== "true") {
    return {
      ok: false,
      warning: `Sandbox image ${image} is missing label ${COMPATIBLE_LABEL}="true" (incompatible with v3 worker-agent). Run \`pnpm sandbox:build\`.`,
    };
  }

  if (expected !== null && stamp !== expected) {
    const cause =
      stamp === "" || stamp === "<no value>"
        ? "it carries no build stamp, so it predates or bypassed `pnpm sandbox:build`"
        : `it was built from a different sandbox/${dockerfileVariant()} (image ${stamp.slice(0, 12)}, on disk ${expected.slice(0, 12)})`;
    return {
      ok: false,
      warning: `Sandbox image ${image} is stale: ${cause}. Checks that rely on image tooling (e.g. CHROME_BIN for \`ng test --browsers=ChromeHeadless\`) will be reported as "skipped (runner missing)". Run \`pnpm sandbox:build\`.`,
    };
  }

  return OK;
}
