import { ProjectConfigV3Schema, type ProjectConfigV3 } from "@sdlc-ai/shared";

export type ConfigParseResult =
  | { ok: true; empty: false; config: ProjectConfigV3 }
  | { ok: false; empty: boolean; syntaxError: string | null; issues: Array<{ path: string; message: string }> };

export function parseConfigJson(rawText: string): ConfigParseResult {
  if (rawText.trim().length === 0) {
    return { ok: false, empty: true, syntaxError: null, issues: [] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      empty: false,
      syntaxError: err instanceof Error ? err.message : "Invalid JSON syntax",
      issues: [],
    };
  }
  const parsed = ProjectConfigV3Schema.safeParse(raw);
  if (parsed.success) {
    return { ok: true, empty: false, config: parsed.data };
  }
  return {
    ok: false,
    empty: false,
    syntaxError: null,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join(".") : "root",
      message: issue.message,
    })),
  };
}
