import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { TableFactory } from "./factory.ts";

/**
 * One-time tokens and codes: one row per token issued. The token or code itself is never stored.
 *
 * - `kind`: `token` for a long random token sent in a link, `code` for a short code a person
 *   types, which only works together with its subject and allows a few wrong guesses.
 * - `purpose`: what it's for, such as `password-reset`. A token only works for its purpose.
 * - `subject`: whose it is, such as a user id or an email address. Stored as given.
 * - `hash`: an HMAC-SHA256 of the token or code with a subkey of the app secret, as hex.
 * - `data`: JSON given when it was issued, returned when it's used.
 * - `uses` / `max_uses`, `attempts` / `max_attempts` (codes only): it stops working when either
 *   runs out, when `expires_at` passes, or when `revoked_at` is set.
 */
export function buildTokensTable<TSchema extends string | undefined>(
  factory: TableFactory<TSchema>,
) {
  // Every name is built up front: Drizzle calls the extraConfig callback lazily.
  const tableName = factory.name("tokens");
  const hashIndex = factory.name("tokens_hash_idx");
  const subjectIndex = factory.name("tokens_subject_idx");
  const expiresIndex = factory.name("tokens_expires_at_idx");
  const kindCheck = factory.name("tokens_kind_check");
  return factory.table(
    tableName,
    {
      id: uuid("id").primaryKey().defaultRandom(),
      kind: text("kind").$type<"token" | "code">().notNull(),
      purpose: text("purpose").notNull(),
      subject: text("subject").notNull(),
      hash: text("hash").notNull(),
      data: jsonb("data").$type<unknown>(),
      uses: integer("uses").notNull().default(0),
      maxUses: integer("max_uses").notNull().default(1),
      attempts: integer("attempts").notNull().default(0),
      maxAttempts: integer("max_attempts"),
      expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
      revokedAt: timestamp("revoked_at", { withTimezone: true }),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
      usedAt: timestamp("used_at", { withTimezone: true }),
    },
    (t) => [
      // Tokens are looked up by hash. Codes are short, so two subjects can share one: they're
      // looked up by subject instead.
      uniqueIndex(hashIndex).on(t.hash).where(sql`kind = 'token'`),
      index(subjectIndex).on(t.subject, t.purpose, t.createdAt),
      index(expiresIndex).on(t.expiresAt),
      check(kindCheck, sql`kind in ('token', 'code')`),
    ],
  );
}

/** The tokens table, as returned by `groundworkTables()`. */
export type TokensTable<TSchema extends string | undefined = string | undefined> = ReturnType<
  typeof buildTokensTable<TSchema>
>;

/** Column names the tokens' SQL relies on. */
export const TOKEN_COLUMNS = [
  "id",
  "kind",
  "purpose",
  "subject",
  "hash",
  "data",
  "uses",
  "max_uses",
  "attempts",
  "max_attempts",
  "expires_at",
  "revoked_at",
  "created_at",
  "used_at",
] as const;
