// Shell-proof runtime image build:
// - Builds `@sdlc-ai/worker-agent` and copies `dist/worker-agent.mjs` to `sandbox/.build/worker-agent.mjs`.
// - Builds `sandbox/Dockerfile.runtime` as `process.env.RUNTIME_IMAGE ?? "sdlc-ai-runtime:local"`.
// - Stamps `sdlc.dockerfile-sha` = sha256(Dockerfile.runtime + "\n---\n" + bootstrap.sh) and `sdlc.worker-sha`.
// Usage: node sandbox/build.mjs
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Label key holding the sha256 of Dockerfile.runtime + bootstrap.sh. */
export const DOCKERFILE_SHA_LABEL = "sdlc.dockerfile-sha";
/** Label key holding the sha256 of the bundled worker-agent.mjs copied into the image. */
export const WORKER_SHA_LABEL = "sdlc.worker-sha";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

const image = process.env.RUNTIME_IMAGE ?? "sdlc-ai-runtime:local";
const docker = process.env.DOCKER_BIN ?? "docker";
const pnpm = process.env.PNPM_BIN ?? "pnpm";

const dockerfile = path.join(here, "Dockerfile.runtime");
const bootstrap = path.join(here, "bootstrap.sh");

if (!fs.existsSync(dockerfile)) {
  console.error(`ERROR: Dockerfile.runtime not found at ${dockerfile}`);
  process.exit(1);
}
if (!fs.existsSync(bootstrap)) {
  console.error(`ERROR: bootstrap.sh not found at ${bootstrap}`);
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

const dockerfileSha = createHash("sha256")
  .update(fs.readFileSync(dockerfile))
  .update("\n---\n")
  .update(fs.readFileSync(bootstrap))
  .digest("hex");
const workerSha = createHash("sha256").update(fs.readFileSync(stagedWorker)).digest("hex");

const platform = process.env.DOCKER_PLATFORM;
const push = process.env.DOCKER_PUSH === "true";

console.log(
  `==> building ${image} (sandbox/Dockerfile.runtime, ${DOCKERFILE_SHA_LABEL}=${dockerfileSha.slice(0, 12)}, ${WORKER_SHA_LABEL}=${workerSha.slice(0, 12)}${platform ? `, platform=${platform}` : ""}${push ? ", push" : ""})`,
);

const labelArgs = [
  "--label",
  `${DOCKERFILE_SHA_LABEL}=${dockerfileSha}`,
  "--label",
  `${WORKER_SHA_LABEL}=${workerSha}`,
];

let dockerArgs;
if (platform || push) {
  // buildx path for cross-platform / registry pushes (used by scripts/aws-deploy.sh).
  dockerArgs = ["buildx", "build"];
  if (platform) dockerArgs.push("--platform", platform);
  dockerArgs.push(push ? "--push" : "--load");
  dockerArgs.push(...labelArgs, "-f", dockerfile, "-t", image, here);
} else {
  dockerArgs = ["build", ...labelArgs, "-f", dockerfile, "-t", image, here];
}

const result = spawnSync(docker, dockerArgs, { stdio: "inherit" });
process.exit(result.status ?? 1);
