// Shell-proof sandbox image build:
// - Builds `@sdlc-ai/worker-agent` and copies `dist/worker-agent.mjs` to `sandbox/.build/worker-agent.mjs`.
// - Supports `--flavor <name>` (e.g. `--flavor dotnet8` -> `Dockerfile.dotnet8` and `sdlc-ai-sandbox:dotnet8`).
// - Explicit `DOCKERFILE` and `SANDBOX_IMAGE` env vars always override defaults.
// - Stamps `sdlc.dockerfile-sha` and `sdlc.worker-sha` labels onto the image.
// Usage: node sandbox/build.mjs [--flavor <name>]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { selectDockerfile } from "./select-dockerfile.mjs";

/** Label key holding the sha256 of the Dockerfile the image was built from. */
export const DOCKERFILE_SHA_LABEL = "sdlc.dockerfile-sha";
/** Label key holding the sha256 of the bundled worker-agent.mjs copied into the image. */
export const WORKER_SHA_LABEL = "sdlc.worker-sha";

function parseFlavorArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--flavor") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        console.error("ERROR: --flavor requires a flavor name (e.g. --flavor dotnet8)");
        process.exit(1);
      }
      return next;
    }
    if (arg?.startsWith("--flavor=")) {
      const val = arg.slice("--flavor=".length);
      if (!val) {
        console.error("ERROR: --flavor requires a non-empty flavor name");
        process.exit(1);
      }
      return val;
    }
  }
  return null;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const flavor = parseFlavorArg(process.argv.slice(2));

const defaultDockerfile = flavor ? `Dockerfile.${flavor}` : selectDockerfile();
const defaultImage = flavor ? `sdlc-ai-sandbox:${flavor}` : "sdlc-ai-sandbox:local";

const file = process.env.DOCKERFILE ?? defaultDockerfile;
const image = process.env.SANDBOX_IMAGE ?? defaultImage;
const docker = process.env.DOCKER_BIN ?? "docker";
const pnpm = process.env.PNPM_BIN ?? "pnpm";

const dockerfile = path.join(here, file);
if (!fs.existsSync(dockerfile)) {
  console.error(`ERROR: Dockerfile not found at ${dockerfile}`);
  process.exit(1);
}

console.log("==> building @sdlc-ai/worker-agent");
const workerBuild = spawnSync(pnpm, ["--filter", "@sdlc-ai/worker-agent", "build"], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (workerBuild.status !== 0) {
  process.exit(workerBuild.status ?? 1);
}

const workerDist = path.join(repoRoot, "packages", "worker-agent", "dist", "worker-agent.mjs");
if (!fs.existsSync(workerDist)) {
  console.error(`ERROR: Expected built bundle at ${workerDist}`);
  process.exit(1);
}

const buildDir = path.join(here, ".build");
const stagedWorker = path.join(buildDir, "worker-agent.mjs");
fs.mkdirSync(buildDir, { recursive: true });
fs.copyFileSync(workerDist, stagedWorker);

const dockerfileSha = createHash("sha256").update(fs.readFileSync(dockerfile)).digest("hex");
const workerSha = createHash("sha256").update(fs.readFileSync(stagedWorker)).digest("hex");

console.log(
  `==> building ${image} (sandbox/${file}, ${DOCKERFILE_SHA_LABEL}=${dockerfileSha.slice(0, 12)}, ${WORKER_SHA_LABEL}=${workerSha.slice(0, 12)})`,
);
const result = spawnSync(
  docker,
  [
    "build",
    "--label",
    `${DOCKERFILE_SHA_LABEL}=${dockerfileSha}`,
    "--label",
    `${WORKER_SHA_LABEL}=${workerSha}`,
    "-f",
    dockerfile,
    "-t",
    image,
    here,
  ],
  { stdio: "inherit" },
);
process.exit(result.status ?? 1);
