import fs from "node:fs";
import path from "node:path";

export interface ResolvedE2eEnv {
  startServer: boolean;
  baseURL: string;
  apiURL: string;
  apiPort: string;
  webPort: string;
  e2eDatabaseUrl: string;
  e2eArtifactsDir: string;
}

function readDotEnvDatabaseUrl(repoRoot: string): string | undefined {
  const envPath = path.resolve(repoRoot, ".env");
  if (!fs.existsSync(envPath)) return undefined;
  const content = fs.readFileSync(envPath, "utf8");
  let found: string | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!line.startsWith("DATABASE_URL=")) continue;
    const rawVal = line.slice("DATABASE_URL=".length).trim();
    const unquoted =
      (rawVal.startsWith("\"") && rawVal.endsWith("\"")) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1)
        : rawVal;
    if (unquoted.length > 0) found = unquoted;
  }
  return found;
}

/** Derives an isolated `*_e2e` database URL from a base Postgres connection string. */
export function deriveE2eDatabaseUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const currentDb = parsed.pathname.replace(/^\//, "") || "sdlc";
  const isolatedDb = currentDb.endsWith("_e2e") ? currentDb : `${currentDb}_e2e`;
  parsed.pathname = `/${isolatedDb}`;
  return parsed.toString();
}

/** Resolves Playwright E2E URLs, ports, isolated Postgres DB, and isolated artifacts dir. */
export function resolveE2eEnv(): ResolvedE2eEnv {
  const startServer = process.env.E2E_START_SERVER === "true";
  const baseURL = process.env.E2E_BASE_URL ?? (startServer ? "http://127.0.0.1:3100" : "http://127.0.0.1:3999");
  const apiURL = process.env.E2E_API_URL ?? (startServer ? "http://127.0.0.1:4100" : "http://127.0.0.1:3998");
  const apiPort = new URL(apiURL).port || (startServer ? "4100" : "3998");
  const webPort = new URL(baseURL).port || (startServer ? "3100" : "3999");

  const repoRoot = typeof __dirname !== "undefined" ? path.resolve(__dirname, "..") : process.cwd();
  const baseDbUrl =
    process.env.DATABASE_URL ??
    readDotEnvDatabaseUrl(repoRoot) ??
    "postgres://sdlc:sdlc@localhost:3997/sdlc";

  const e2eDatabaseUrl = process.env.E2E_DATABASE_URL ?? deriveE2eDatabaseUrl(baseDbUrl);
  const e2eArtifactsDir =
    process.env.E2E_ARTIFACTS_DIR ?? path.resolve(repoRoot, ".sdlc-run/e2e-artifacts");

  return {
    startServer,
    baseURL,
    apiURL,
    apiPort,
    webPort,
    e2eDatabaseUrl,
    e2eArtifactsDir,
  };
}
