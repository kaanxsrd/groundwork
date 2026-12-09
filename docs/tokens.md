# One-time tokens and codes

Password resets, email verification, invites and magic links all need a token that's sent once, works once (or a few times), and stops working after a while. Codes a person types, such as a six-digit email code, also need a cap on wrong guesses. `gw.tokens` keeps both in your Postgres. Only an HMAC of each is stored, and each works at most as often as allowed, even when it's used twice at the same moment.

```ts
const passwordReset = gw.tokens.define<{ email: string }>("password-reset", { expiresIn: "1h" });

// "Forgot your password?": send a link
const { token } = await passwordReset.issue(user.id, { data: { email: user.email } });
await sendMail(user.email, `https://app.example.com/reset?token=${token}`);

// The link's form: use the token and set the password in one transaction
const result = await db.transaction(async (tx) => {
  const used = await passwordReset.consume(token, { tx });
  if (used.ok) await tx.update(users).set({ passwordHash }).where(eq(users.id, used.subject));
  return used;
});
if (!result.ok) return Response.json({ error: result.reason }, { status: 400 }); // "expired", "used", …
```

Export the `tokens` table from your schema (`const { tokens } = groundworkTables()`) and generate its migration. On its own: `createTokens({ db, table: tokens, secret })` from `@vantedev/groundwork/tokens`, with the [app secret](core-concepts.md#the-app-secret).

Which to use:

- **A link** (password reset, email change, invite, magic link): a token from `define()`. It's 43 random characters, so it can't be guessed, and it works on its own.
- **Something a person types** (an email or SMS code, a code to link a Discord account): a code from `defineCode()`. It's short, so it only works together with its subject, and only a few wrong guesses are allowed.
- **A login that lasts**: your auth library's sessions. For a machine that calls your API, [API keys](api-keys.md).

## Tokens for links

`define(purpose, { expiresIn, maxUses })` defines the tokens for one purpose and returns a handle. A token only works for the purpose it was issued for.

| Option | Default | |
| --- | --- | --- |
| `expiresIn` | `"1h"` | How long a token works, at least `"1s"`. |
| `maxUses` | `1` | How often it works, up to 1,000,000: 25 for an invite link that 25 people can use, say. |

`issue(subject, { data, expiresIn, maxUses, tx })` returns `{ token, id, expiresAt }`. Send `token` and forget it: only its hash is stored, so it can't be shown again. `subject` is whose token it is, such as a user id. `data` is any JSON you want back when it's used, typed by `define<TData>()`. It's stored as is, so don't put secrets in it. With `tx`, the token only exists if the transaction commits.

`consume(token, { tx })` uses the token once and returns what it was issued with, or why it doesn't work:

```ts
{ ok: true, id, subject, data, uses, maxUses, expiresAt }
{ ok: false, reason: "not_found" | "expired" | "used" | "revoked" }
```

`not_found` covers a token that was never issued, belongs to another purpose, or was cleaned up. `uses` counts this use. With `tx`, the use counts only if the transaction commits, so a password change that fails leaves the token working.

`check(token)` returns the same without using the token, for the page that shows the "new password" form before it's sent. Its `uses` doesn't count a use.

## Codes to type

`defineCode(purpose, options)` defines short codes for one purpose.

| Option | Default | |
| --- | --- | --- |
| `expiresIn` | `"10m"` | How long a code works, at least `"1s"`. |
| `length` | `6` | Characters, 4 to 12. |
| `alphabet` | `"digits"` | Or `"alphanumeric"`: the digits 2 to 9 and the letters without I, L and O, which can't be mistaken for each other. Codes are shown in capitals and matched in any case. |
| `maxAttempts` | `5` | Wrong guesses, up to 100, before the code stops working. |

`issue(subject, { data, expiresIn, tx })` returns `{ code, id, expiresAt }`, and revokes the subject's previous code for this purpose, so only the latest one works. The subject is usually what the code was sent to, such as an email address.

`consume(subject, code, { tx })` checks the code against the subject's current one. Spaces and dashes in what was typed are ignored, so `123 456` and `123-456` work.

```ts
const emailCode = gw.tokens.defineCode("email.verify");
const result = await emailCode.consume(email, typed);
if (!result.ok && result.reason === "wrong_code") {
  return `That's not it. ${result.attemptsLeft} tries left.`;
}
```

On failure, `reason` is one of the reasons tokens have, or one of these two:

- `wrong_code`: `attemptsLeft` tries are left.
- `too_many_attempts`: the last wrong guess used up `maxAttempts`, and the code no longer works, even when it's right. Ask for a new code.

Guesses that arrive at the same moment are counted one after another, so `maxAttempts` holds even then.

> [!IMPORTANT]
> `maxAttempts` limits guesses at one code, but each new code allows `maxAttempts` more. Someone who can ask for new codes as often as they like gets as many guesses as they like. [Rate-limit](rate-limiting.md) sending codes and checking them, per subject and per IP address:
>
> ```ts
> const codeSends = gw.rateLimit.rule({ name: "email-code:send", limit: 5, window: "1h" });
>
> const sent = await codeSends.check(email);
> if (!sent.allowed) return new Response("Too many codes", { status: 429, headers: sent.headers });
> ```

## Revoking, listing and cleaning up

- `handle.revoke({ id })` stops one token or code working, and `handle.revoke({ subject })` stops all of a subject's for that purpose, such as every invite to a team. Both return how many they revoked.
- `gw.tokens.revokeAll(subject)` revokes every token and code of a subject, whatever its purpose: for a deleted account, or when a user changes their password and every reset link should stop working.
- `handle.list(subject)` returns a subject's tokens or codes that still work, newest first, up to 100: id, kind, data, uses, attempts, and when they were created and expire. Never the token or code itself.
- `gw.tokens.cleanup({ olderThan })` deletes tokens and codes that expired, were revoked or were used up more than `olderThan` ago (default `"1d"`). With the jobs module set up, `createGroundwork` runs it hourly as `groundwork.tokens-cleanup` (turn it off with `jobs: { tokensCleanup: false }`).

## Purposes and subjects

A purpose is 1 to 100 letters, digits or `_ . : -`, such as `password-reset` or `team.invite`. Define each one once, as a token or as a code: defining it again throws. Use a separate purpose for each thing a token unlocks, so a token sent for one thing can never be used for another.

A subject is up to 500 characters. It's stored as given, not hashed, so that `list` and `revoke` can find it. Make it the same each time: lower-case an email address before using it as a subject, for example.

## How it works

Each token or code is one row. Its hash is an HMAC-SHA256, with a key derived from the app secret for tokens only, of the purpose and the token; for a code, also of the subject. Someone with a copy of the database but not the secret can't check guesses of a code against it.

Using a token is one `UPDATE` that adds a use to the row with that hash only while it has uses left, hasn't expired and isn't revoked, so of any number of concurrent uses, at most `maxUses` succeed. Checking a code is one `UPDATE` of the subject's latest code that counts either a use (the hash matches) or a wrong guess (it doesn't). The row lock makes concurrent guesses take turns, so each sees the last one's count.

After the [secret is rotated](core-concepts.md#rotating-the-secret), tokens and codes issued under a previous secret keep working until they expire. In tests, `createTestClock` drives their expiry like everything else.
