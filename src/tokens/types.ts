import type { Clock } from "../internal/clock.ts";
import type { PreviousSecretsSource, SecretSource } from "../internal/crypto.ts";
import type { GroundworkDatabase } from "../internal/db.ts";
import type { Duration } from "../internal/duration.ts";
import type { OpenTelemetryApi } from "../internal/telemetry.ts";
import type { TokensTable } from "../schema/tokens.ts";

export interface TokensOptions {
  readonly db: GroundworkDatabase;
  /** The `tokens` table from `groundworkTables()`. */
  readonly table: TokensTable;
  /**
   * The app secret, or a function that returns it on first use. Tokens and codes are stored as
   * HMACs with a subkey derived from it. `cleanup()` never needs it.
   */
  readonly secret: SecretSource;
  /** Secrets used before `secret`: tokens issued under one of them keep working until they expire. */
  readonly previousSecrets?: PreviousSecretsSource | undefined;
  /** For tests: the time to use instead of the database's `now()`. */
  readonly clock?: Clock | undefined;
  /** Your `@opentelemetry/api` (`import * as otel from "@opentelemetry/api"`), to trace each use of a token or code. Defaults to no tracing. */
  readonly opentelemetry?: OpenTelemetryApi | undefined;
}

export interface TokenDefinition {
  /** How long a token works. Defaults to `"1h"`. */
  readonly expiresIn?: Duration | undefined;
  /** How many times it can be used, such as 25 for an invite link. Defaults to 1. */
  readonly maxUses?: number | undefined;
}

export interface CodeDefinition {
  /** How long a code works. Defaults to `"10m"`. */
  readonly expiresIn?: Duration | undefined;
  /** Characters in a code, 4 to 12. Defaults to 6. */
  readonly length?: number | undefined;
  /**
   * `"digits"` (the default), or `"alphanumeric"`: digits 2 to 9 and letters without I, L and O,
   * which can't be mistaken for each other, matched case-insensitively.
   */
  readonly alphabet?: "digits" | "alphanumeric" | undefined;
  /** Wrong guesses before the code stops working. Defaults to 5. */
  readonly maxAttempts?: number | undefined;
}

export interface IssueOptions<TData> {
  /** Any JSON, returned when the token is used, such as the address being verified. */
  readonly data?: TData | undefined;
  /** Overrides the definition's `expiresIn`. */
  readonly expiresIn?: Duration | undefined;
  /** Issue inside this transaction: the token only exists if it commits. */
  readonly tx?: GroundworkDatabase | undefined;
}

export interface IssueTokenOptions<TData> extends IssueOptions<TData> {
  /** Overrides the definition's `maxUses`. */
  readonly maxUses?: number | undefined;
}

export interface Issued {
  readonly id: string;
  readonly expiresAt: Date;
}

export interface IssuedToken extends Issued {
  /** 43 URL-safe characters. Send it, and forget it: only its hash is stored. */
  readonly token: string;
}

export interface IssuedCode extends Issued {
  /** Send it, and forget it: only its hash is stored. */
  readonly code: string;
}

export interface UseOptions {
  /**
   * Use it inside this transaction, so it's only used up if the transaction commits, together
   * with what it was used for (setting the new password, say).
   */
  readonly tx?: GroundworkDatabase | undefined;
}

/** A token or code that worked. */
export interface TokenUse<TData> {
  readonly ok: true;
  readonly id: string;
  readonly subject: string;
  /** What `issue()` was given, or `null`. */
  readonly data: TData | null;
  /** Uses so far: from `consume()`, counting this one; from `check()`, before it. */
  readonly uses: number;
  readonly maxUses: number;
  readonly expiresAt: Date;
}

/**
 * Why a token didn't work: there's none like it (never issued, for another purpose, or cleaned
 * up), it expired, it was used up, or it was revoked.
 */
export type TokenFailureReason = "not_found" | "expired" | "used" | "revoked";

/**
 * Why a code didn't work. `wrong_code` leaves `attemptsLeft` tries; on the last wrong one it's
 * `too_many_attempts`. A new code for the same subject replaces the previous one.
 */
export type CodeFailureReason = TokenFailureReason | "wrong_code" | "too_many_attempts";

export interface TokenFailure {
  readonly ok: false;
  readonly reason: TokenFailureReason;
}

export interface CodeFailure {
  readonly ok: false;
  readonly reason: CodeFailureReason;
  /** Wrong guesses left on the subject's current code; 0 when there's no code to guess. */
  readonly attemptsLeft: number;
}

export type TokenResult<TData> = TokenUse<TData> | TokenFailure;
export type CodeResult<TData> = TokenUse<TData> | CodeFailure;

/** A token or code that still works, from `list()`. */
export interface TokenInfo<TData = unknown> {
  readonly id: string;
  readonly kind: "token" | "code";
  readonly purpose: string;
  readonly subject: string;
  readonly data: TData | null;
  readonly uses: number;
  readonly maxUses: number;
  /** Wrong guesses so far; always 0 for a token. */
  readonly attempts: number;
  readonly maxAttempts: number | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

/** What `revoke()` revokes: one token by id, or every one of a subject's. */
export type RevokeTarget = { readonly id: string } | { readonly subject: string };

interface Handle<TData> {
  readonly purpose: string;
  /** Stops a token or code working: one by id, or all of a subject's for this purpose. Returns how many. */
  revoke(target: RevokeTarget, options?: UseOptions): Promise<number>;
  /** A subject's tokens or codes for this purpose that still work, newest first. */
  list(subject: string): Promise<TokenInfo<TData>[]>;
}

/** Long random tokens for links: password resets, email changes, invites, magic links. */
export interface TokenHandle<TData> extends Handle<TData> {
  issue(subject: string, options?: IssueTokenOptions<TData>): Promise<IssuedToken>;
  /** Uses the token once. It works at most `maxUses` times, even when used at the same moment. */
  consume(token: string, options?: UseOptions): Promise<TokenResult<TData>>;
  /** Whether the token works, without using it: for the page that shows a "new password" form. */
  check(token: string, options?: UseOptions): Promise<TokenResult<TData>>;
}

/** Short codes a person types, such as a six-digit email code. Each works only with its subject. */
export interface CodeHandle<TData> extends Handle<TData> {
  /** Issues a code and revokes the subject's previous one for this purpose. */
  issue(subject: string, options?: IssueOptions<TData>): Promise<IssuedCode>;
  /**
   * Checks the code against the subject's current one and uses it if it matches. A wrong guess
   * counts against `maxAttempts`, even when guesses arrive at the same moment.
   */
  consume(subject: string, code: string, options?: UseOptions): Promise<CodeResult<TData>>;
}

export interface Tokens {
  /**
   * Defines tokens for one purpose. `data` is typed by the type parameter:
   *
   * ```ts
   * const passwordReset = gw.tokens.define<{ email: string }>("password-reset", { expiresIn: "1h" });
   * ```
   */
  define<TData = unknown>(purpose: string, definition?: TokenDefinition): TokenHandle<TData>;
  /** Defines short codes for one purpose, such as `email.verify`. */
  defineCode<TData = unknown>(purpose: string, definition?: CodeDefinition): CodeHandle<TData>;
  /** Revokes every token and code of a subject, whatever its purpose: for a deleted account. */
  revokeAll(subject: string, options?: UseOptions): Promise<number>;
  /**
   * Deletes tokens and codes that stopped working more than `olderThan` ago (default `"1d"`),
   * and returns how many. `createGroundwork` schedules this every hour.
   */
  cleanup(options?: { readonly olderThan?: Duration | undefined }): Promise<number>;
}
