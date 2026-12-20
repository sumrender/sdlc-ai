/** The fields of a PostgreSQL driver error this codebase inspects. */
export interface PgErrorInfo {
  /** SQLSTATE code, e.g. `23505`. */
  code: string;
  /** Violated constraint name, when the driver reports one (`constraint` or `constraint_name`). */
  constraint?: string;
}

const MAX_CAUSE_DEPTH = 5;

/**
 * Walks `err` and its nested `.cause` chain (up to depth 5) and returns the first PostgreSQL error
 * whose SQLSTATE code satisfies `predicate`, or `null` when none does.
 */
export function findPgError(err: unknown, predicate: (code: string) => boolean): PgErrorInfo | null {
  let current: unknown = err;
  for (let i = 0; i < MAX_CAUSE_DEPTH && current && typeof current === "object"; i += 1) {
    if ("code" in current && typeof current.code === "string" && predicate(current.code)) {
      const constraint =
        "constraint" in current && typeof current.constraint === "string"
          ? current.constraint
          : "constraint_name" in current && typeof current.constraint_name === "string"
            ? current.constraint_name
            : undefined;
      return constraint === undefined ? { code: current.code } : { code: current.code, constraint };
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return null;
}

/** SQLSTATE code of the first PostgreSQL error in `err`'s cause chain, or `null`. */
export function pgErrorCode(err: unknown): string | null {
  return findPgError(err, () => true)?.code ?? null;
}

/**
 * Returns `true` when `err` (or any nested `.cause` up to depth 5) represents
 * a PostgreSQL unique constraint violation (`23505`).
 */
export function isPgUniqueViolation(err: unknown): boolean {
  return findPgError(err, (code) => code === "23505") !== null;
}
