import { getTableColumns, getTableName, type Table } from "drizzle-orm";
import { GroundworkError } from "./errors.ts";

/** Whether `value` is a Drizzle table with all of `columns`. Never throws. */
export function hasTableColumns(value: unknown, columns: readonly string[]): boolean {
  try {
    const names = Object.values(getTableColumns(value as Table)).map((column) => column.name);
    return columns.every((column) => names.includes(column));
  } catch {
    return false;
  }
}

/**
 * Checks at startup that `table` has the columns a module's SQL relies on, so passing the wrong
 * table fails with a clear message instead of a SQL error on the first request.
 */
export function assertTableColumns(
  table: Table,
  columns: readonly string[],
  expected: string,
): void {
  let names: string[];
  try {
    names = Object.values(getTableColumns(table)).map((column) => column.name);
  } catch {
    throw new GroundworkError("invalid_config", `table must be the ${expected}.`);
  }
  const missing = columns.filter((column) => !names.includes(column));
  if (missing.length > 0) {
    throw new GroundworkError(
      "invalid_config",
      `Table "${getTableName(table)}" is not the ${expected} (missing ${missing.join(", ")}).`,
    );
  }
}
