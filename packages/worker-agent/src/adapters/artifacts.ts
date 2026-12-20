import fs from "node:fs";
import path from "node:path";
import type { ArtifactType, WorkerUploadedArtifact } from "@sdlc-ai/shared";
import { uploadArtifact, type LogFn } from "../client.js";

function classifyArtifact(filePath: string): { type: ArtifactType; contentType: string } {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".webm":
      return { type: "VIDEO", contentType: "video/webm" };
    case ".mp4":
      return { type: "VIDEO", contentType: "video/mp4" };
    case ".png":
      return { type: "SCREENSHOT", contentType: "image/png" };
    case ".jpg":
    case ".jpeg":
      return { type: "SCREENSHOT", contentType: "image/jpeg" };
    case ".webp":
      return { type: "SCREENSHOT", contentType: "image/webp" };
    case ".zip":
      return { type: "TRACE", contentType: "application/zip" };
    case ".html":
      return { type: "REPORT", contentType: "text/html" };
    case ".json":
      return { type: "REPORT", contentType: "application/json" };
    case ".log":
    case ".txt":
      return { type: "LOG", contentType: "text/plain" };
    default:
      return { type: "REPORT", contentType: "application/octet-stream" };
  }
}

const MAX_ARTIFACT_FILES = 100;
const MAX_SINGLE_ARTIFACT_BYTES = 50 * 1024 * 1024;

function walkArtifactFiles(
  rootDir: string,
  currentDir: string,
  out: Array<{ absPath: string; relName: string }>,
): void {
  if (out.length >= MAX_ARTIFACT_FILES) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_ARTIFACT_FILES) break;
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkArtifactFiles(rootDir, abs, out);
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, abs).split(path.sep).join("/");
      out.push({ absPath: abs, relName: rel });
    }
  }
}

export interface CollectArtifactsOptions {
  artifactPrefix?: string;
}

export async function collectAndUploadArtifactsFromDirs(
  repoDir: string,
  candidateDirs: Iterable<string>,
  artifactUploadUrl: string,
  runToken: string,
  log: LogFn,
  options: CollectArtifactsOptions = {},
): Promise<WorkerUploadedArtifact[]> {
  const uploaded: WorkerUploadedArtifact[] = [];
  const uploadedAbs = new Set<string>();
  const prefix = options.artifactPrefix?.trim().replace(/^\/+|\/+$/g, "") || "";

  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    const files: Array<{ absPath: string; relName: string }> = [];
    walkArtifactFiles(dir, dir, files);
    const dirBase = path.relative(path.resolve(repoDir), dir).split(path.sep).join("/") || path.basename(dir);

    for (const file of files) {
      if (uploadedAbs.has(file.absPath)) continue;
      uploadedAbs.add(file.absPath);
      const stat = fs.statSync(file.absPath);
      if (stat.size > MAX_SINGLE_ARTIFACT_BYTES) {
        log(`[warn] Skipping oversized artifact ${file.relName} (${stat.size} bytes)`, "system");
        continue;
      }
      const data = fs.readFileSync(file.absPath);
      const { type, contentType } = classifyArtifact(file.absPath);
      const artifactName = prefix ? `${prefix}/${dirBase}/${file.relName}` : `${dirBase}/${file.relName}`;
      try {
        const res = await uploadArtifact(
          { artifactUploadUrl },
          { name: artifactName, type, contentType, data },
          runToken,
        );
        uploaded.push(res);
      } catch (err) {
        log(
          `[warn] Failed to upload artifact ${artifactName}: ${err instanceof Error ? err.message : String(err)}`,
          "system",
        );
      }
    }
  }

  return uploaded;
}
