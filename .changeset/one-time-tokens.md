---
"@vantedev/groundwork": minor
---

**One-time tokens and codes: `gw.tokens`.** For password resets, email changes, invites, magic links and codes a person types, kept in a new `tokens` table:

```ts
const passwordReset = gw.tokens.define<{ email: string }>("password-reset", { expiresIn: "1h" });
const { token } = await passwordReset.issue(user.id, { data: { email: user.email } });
const result = await passwordReset.consume(token, { tx }); // { ok: true, subject, data } or { ok: false, reason }

const emailCode = gw.tokens.defineCode("email.verify"); // six digits, ten minutes, five tries
const checked = await emailCode.consume(email, typedCode); // "wrong_code" with attemptsLeft
```

- Only an HMAC of each token or code is stored, with a key derived from the app secret. After a secret rotation, ones issued under `previousSecrets` keep working until they expire.
- A token works at most `maxUses` times (default 1), even when used at the same moment. `consume({ tx })` only counts if your transaction commits; `check()` looks without using it.
- A code only works with its subject, ignores spaces and dashes, and stops working after `maxAttempts` wrong guesses, even guesses that arrive at once. A new code replaces the subject's previous one. `alphabet: "alphanumeric"` leaves out look-alike characters and matches in any case.
- Failures say why: `not_found`, `expired`, `used`, `revoked`, and for codes `wrong_code` and `too_many_attempts`.
- `revoke({ id } | { subject })`, `list(subject)` and `gw.tokens.revokeAll(subject)`; `createGroundwork` cleans up spent tokens hourly as `groundwork.tokens-cleanup`.

Export `tokens` from your schema (`const { tokens } = groundworkTables()`) and generate its migration. On its own: `createTokens` from `@vantedev/groundwork/tokens`. See [the tokens guide](https://groundwork.vante.app/docs/tokens).
