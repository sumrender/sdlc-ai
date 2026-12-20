function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matches a GitHub check/workflow name against a pattern:
 * - Wildcard patterns containing `*` or `?` match case-insensitively across the full name.
 * - Plain patterns match case-insensitively as a substring.
 */
export function matchesCheckPattern(name: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed.includes("*") || trimmed.includes("?")) {
    let regexStr = "^";
    for (const ch of trimmed) {
      if (ch === "*") regexStr += ".*";
      else if (ch === "?") regexStr += ".";
      else regexStr += escapeRegexLiteral(ch);
    }
    regexStr += "$";
    return new RegExp(regexStr, "i").test(name);
  }
  return name.toLowerCase().includes(trimmed.toLowerCase());
}

/**
 * Evaluates whether a GitHub check name is included by a `GITHUB_CHECKS` stage's
 * `include` and `exclude` filters.
 */
export function matchesCheckFilter(
  name: string,
  include: readonly string[],
  exclude: readonly string[],
): boolean {
  if (include.length > 0 && !include.some((pat) => matchesCheckPattern(name, pat))) {
    return false;
  }
  if (exclude.some((pat) => matchesCheckPattern(name, pat))) {
    return false;
  }
  return true;
}
