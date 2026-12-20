/**
 * Unwraps the row from `INSERT/UPDATE ... RETURNING` on a row the statement is known to write.
 * Throws instead of letting an `undefined` row flow on when that invariant is ever broken.
 */
export function requireReturnedRow<T>(row: T | undefined, operation: string): T {
  if (row === undefined) throw new Error(`${operation} returned no row`);
  return row;
}
