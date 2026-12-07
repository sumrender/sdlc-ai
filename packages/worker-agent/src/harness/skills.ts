import fs from "node:fs";
import path from "node:path";
import type { AgentSkillDto } from "@sdlc-ai/shared";

interface ParsedFrontmatter {
  name?: string;
  description?: string;
}

function parseMarkdownFrontmatter(raw: string): ParsedFrontmatter {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match?.[1]) return {};
  const out: ParsedFrontmatter = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv?.[1]) continue;
    const key = kv[1].trim().toLowerCase();
    const rawVal = (kv[2] ?? "").trim().replace(/^["']|["']$/g, "");
    if (!rawVal) continue;
    if (key === "name" && !out.name) out.name = rawVal;
    if (key === "description" && !out.description) out.description = rawVal;
  }
  return out;
}

const SKILL_ROOTS: ReadonlyArray<{ relDir: string; source: string }> = [
  { relDir: ".agents/skills", source: ".agents/skills" },
  { relDir: ".opencode/skills", source: ".opencode/skills" },
  { relDir: ".claude/skills", source: ".claude/skills" },
];

/**
 * Scans standard repository skill and command directories (`.agents/skills`,
 * `.opencode/skills`, `.claude/skills`, `.opencode/commands`) without mutating files.
 */
export function discoverRepoSkills(repoDir: string): AgentSkillDto[] {
  const results: AgentSkillDto[] = [];
  const seen = new Set<string>();

  for (const root of SKILL_ROOTS) {
    const absRoot = path.join(repoDir, root.relDir);
    if (!fs.existsSync(absRoot)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillFile = path.join(absRoot, entry.name, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;
      let raw = "";
      try {
        raw = fs.readFileSync(skillFile, "utf8");
      } catch {
        continue;
      }
      const fm = parseMarkdownFrontmatter(raw);
      const name = fm.name || entry.name;
      const key = `skill:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        id: name,
        name,
        description: fm.description ?? "",
        kind: "skill",
        source: root.source,
      });
    }
  }

  const commandsDir = path.join(repoDir, ".opencode/commands");
  if (fs.existsSync(commandsDir)) {
    try {
      for (const entry of fs.readdirSync(commandsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const name = entry.name.slice(0, -3);
        if (!name) continue;
        let raw = "";
        try {
          raw = fs.readFileSync(path.join(commandsDir, entry.name), "utf8");
        } catch {
          raw = "";
        }
        const fm = parseMarkdownFrontmatter(raw);
        const key = `command:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          id: name,
          name,
          description: fm.description ?? "",
          kind: "command",
          source: ".opencode/commands",
        });
      }
    } catch {
      // Ignore unreadable commands directory.
    }
  }

  return results;
}

/**
 * Merges server-reported skills/commands with repository-discovered entries,
 * deduplicating by `kind:name`.
 */
export function mergeDiscoveredSkills(
  ...groups: ReadonlyArray<readonly AgentSkillDto[]>
): AgentSkillDto[] {
  const out: AgentSkillDto[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const item of group) {
      const key = `${item.kind}:${item.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
