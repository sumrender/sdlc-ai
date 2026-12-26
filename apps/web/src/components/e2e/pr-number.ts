/** Parses the optional PR number field; empty input is valid and yields no value. */
export function parseStrictPrNumber(raw: string): { value: number | undefined; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: undefined, error: null };
  if (!/^\d+$/.test(trimmed)) {
    return { value: undefined, error: "Pull request number must be a positive integer (digits only)." };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { value: undefined, error: "Pull request number must be a positive integer." };
  }
  return { value: num, error: null };
}
