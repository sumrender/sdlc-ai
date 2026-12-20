/**
 * Returns `true` when `err` (or any nested `.cause` up to depth 5) represents
 * a PostgreSQL unique constraint violation (`23505`).
 */
export function isPgUniqueViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let i = 0; i < 5 && current && typeof current === "object"; i += 1) {
    if ("code" in current && (current as { code?: unknown }).code === "23505") {
      return true;
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}
