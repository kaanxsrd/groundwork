/**
 * `@vantedev/groundwork/tokens`: one-time tokens for links (password resets, email changes,
 * invites, magic links) and short codes to type (email codes, confirmations). Only their HMACs
 * are stored; each works at most as often as allowed, even when used at the same moment, and a
 * code allows only a few wrong guesses.
 *
 * ```ts
 * import { createTokens } from "@vantedev/groundwork/tokens";
 *
 * const tokens = createTokens({ db, table: tokensTable, secret });
 * const emailCode = tokens.defineCode("email.verify", { expiresIn: "10m" });
 * const { code } = await emailCode.issue(email);
 * const result = await emailCode.consume(email, typedCode);
 * if (!result.ok && result.reason === "wrong_code") return `Wrong code, ${result.attemptsLeft} tries left`;
 * ```
 *
 * @module @vantedev/groundwork/tokens
 */
export { createTokens } from "./tokens.ts";
export type {
  CodeDefinition,
  CodeFailure,
  CodeFailureReason,
  CodeHandle,
  CodeResult,
  Issued,
  IssuedCode,
  IssuedToken,
  IssueOptions,
  IssueTokenOptions,
  RevokeTarget,
  TokenDefinition,
  TokenFailure,
  TokenFailureReason,
  TokenHandle,
  TokenInfo,
  TokenResult,
  Tokens,
  TokensOptions,
  TokenUse,
  UseOptions,
} from "./types.ts";
