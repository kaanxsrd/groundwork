import { type SQL, sql } from "drizzle-orm";
import { GroundworkError } from "./errors.ts";

/** Where a newest-first page continues from: the last record of the previous page. */
export interface PageAfter {
  readonly id: string;
  readonly createdAt: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Keyset pagination, newest first. Records carry `createdAt` in milliseconds while Postgres keeps
 * microseconds, so both the order and the comparison use the time cut to milliseconds; otherwise
 * a row in the same millisecond as the last one could be skipped.
 */
export const newestFirst = (alias: string): SQL =>
  sql.raw(`date_trunc('milliseconds', ${alias}.created_at) desc, ${alias}.id desc`);

/** The condition for rows after `after` in newestFirst order. */
export function afterCondition(alias: string, after: unknown): SQL {
  const record = after as Partial<PageAfter> | null;
  if (
    typeof record !== "object" ||
    record === null ||
    typeof record.id !== "string" ||
    !UUID.test(record.id) ||
    !(record.createdAt instanceof Date) ||
    Number.isNaN(record.createdAt.getTime())
  ) {
    throw new GroundworkError(
      "invalid_argument",
      "after must be the last record of the previous page (with its id and createdAt).",
    );
  }
  return sql`(date_trunc('milliseconds', ${sql.raw(alias)}.created_at), ${sql.raw(alias)}.id) < (${record.createdAt.toISOString()}::timestamptz, ${record.id}::uuid)`;
}
