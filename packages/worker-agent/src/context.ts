import fs from "node:fs";
import path from "node:path";
import type { Component } from "@sdlc-ai/shared";

const MAX_FILE_BYTES = 3072; // 3 KB per file
const MAX_TOTAL_BYTES = 12288; // 12 KB total across context files

function truncateUtf8ByBytes(text: string, maxBytes: number): { text: string; truncated: boolean; bytesUsed: number } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false, bytesUsed: buf.length };
  }
  let end = maxBytes;
  // Walk back past any UTF-8 continuation bytes (10xxxxxx) so we never split a code point.
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end).toString("utf8");
  return { text: sliced, truncated: true, bytesUsed: end };
}

function resolveInsideRepo(repoRealPath: string, relativePath: string): string | null {
  const trimmed = relativePath.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) return null;
  const candidate = path.resolve(repoRealPath, trimmed);
  const rel = path.relative(repoRealPath, candidate);
  if (rel === ".." || rel.startsWith(`..${path.sep}`)) return null;
  if (!fs.existsSync(candidate)) return null;
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  const realRel = path.relative(repoRealPath, realTarget);
  if (realRel === ".." || realRel.startsWith(`..${path.sep}`)) return null;
  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) return null;
  return realTarget;
}

/**
 * Reads repository `contextFiles` (capping at 3 KB per file and 12 KB total)
 * and appends `integrations[]` notes from `affectedComponents`.
 */
export async function loadContextText(
  repoDir: string,
  contextFiles: readonly string[],
  affectedComponents: readonly Component[],
): Promise<string> {
  const repoRealPath = fs.existsSync(repoDir) ? fs.realpathSync(repoDir) : path.resolve(repoDir);
  const sections: string[] = [];
  const seenFiles = new Set<string>();
  let remainingTotal = MAX_TOTAL_BYTES;

  for (const relPath of contextFiles) {
    if (remainingTotal <= 0) break;
    const filePath = resolveInsideRepo(repoRealPath, relPath);
    if (!filePath || seenFiles.has(filePath)) continue;
    seenFiles.add(filePath);

    const raw = fs.readFileSync(filePath, "utf8");
    const limit = Math.min(MAX_FILE_BYTES, remainingTotal);
    const { text, truncated, bytesUsed } = truncateUtf8ByBytes(raw, limit);
    remainingTotal = Math.max(0, remainingTotal - bytesUsed);

    const normalizedName = relPath.trim().replace(/\\/g, "/");
    sections.push(`### ${normalizedName}\n${text.trimEnd()}${truncated ? "\n[truncated]" : ""}`);
  }

  const integrationLines: string[] = [];
  for (const comp of affectedComponents) {
    for (const integration of comp.integrations) {
      integrationLines.push(`- **${comp.name} (${comp.id}) — ${integration.name}**: ${integration.notes}`);
    }
  }

  const parts: string[] = [];
  if (sections.length > 0) {
    parts.push(`## Repository Context\n\n${sections.join("\n\n")}`);
  }
  if (integrationLines.length > 0) {
    parts.push(`## Component Integrations\n\n${integrationLines.join("\n")}`);
  }

  return parts.join("\n\n");
}
