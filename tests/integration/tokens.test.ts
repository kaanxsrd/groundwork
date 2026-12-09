import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { createGroundwork } from "../../src/index.ts";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createTestClock } from "../../src/testing/index.ts";
import { createTokens } from "../../src/tokens/index.ts";
import type { TokensOptions } from "../../src/tokens/types.ts";
import { altTokens, jobSchedules, jobs, tokens as tokensTable } from "../fixtures/schema.ts";
import { useTestDatabase } from "../support/database.ts";
import { TEST_SECRET, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();
const OTHER_SECRET = "another-test-secret-for-rotation-0123456789";

function tokensWith(options: Partial<TokensOptions> = {}) {
  return createTokens({
    db: database.current.db,
    table: tokensTable,
    secret: TEST_SECRET,
    ...options,
  });
}

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
  } catch (error) {
    return isGroundworkError(error) ? error.code : `not a GroundworkError: ${String(error)}`;
  }
  return undefined;
}

describe("tokens", () => {
  test("a token works once, carries its subject and data, and says why it stopped working", async () => {
    const tokens = tokensWith();
    const reset = tokens.define<{ email: string }>(unique("reset"), { expiresIn: "1h" });
    const user = unique("user");
    const issued = await reset.issue(user, { data: { email: "ana@example.com" } });
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // check() doesn't use it
    expect(await reset.check(issued.token)).toMatchObject({ ok: true, uses: 0 });
    const used = await reset.consume(issued.token);
    expect(used).toMatchObject({
      ok: true,
      id: issued.id,
      subject: user,
      data: { email: "ana@example.com" },
      uses: 1,
      maxUses: 1,
    });
    expect(await reset.consume(issued.token)).toEqual({ ok: false, reason: "used" });
    expect(await reset.check(issued.token)).toEqual({ ok: false, reason: "used" });
    expect(await reset.consume("not-a-token")).toEqual({ ok: false, reason: "not_found" });
    expect(await reset.consume("x".repeat(43))).toEqual({ ok: false, reason: "not_found" });
  });

  test("a token only works for its own purpose", async () => {
    const tokens = tokensWith();
    const reset = tokens.define(unique("reset"));
    const invite = tokens.define(unique("invite"));
    const { token } = await reset.issue(unique("user"));
    expect(await invite.consume(token)).toEqual({ ok: false, reason: "not_found" });
    expect((await reset.consume(token)).ok).toBe(true);
  });

  test("the token itself is never stored", async () => {
    const tokens = tokensWith();
    const magic = tokens.define(unique("magic"));
    const { id, token } = await magic.issue(unique("user"));
    const [row] = await database.current.rows<{ row: string }>(
      sql`select row_to_json(t)::text as row from ${tokensTable} t where id = ${id}::uuid`,
    );
    expect(row?.row).toBeDefined();
    expect(row?.row.includes(token)).toBe(false);
  });

  test("expired and revoked tokens stop working; list() shows the ones that still work", async () => {
    const clock = createTestClock("2026-12-09T10:00:00Z");
    const tokens = tokensWith({ clock });
    const invite = tokens.define(unique("invite"), { expiresIn: "1h", maxUses: 3 });
    const team = unique("team");
    const first = await invite.issue(team, { data: { role: "member" } });
    clock.advance("1m");
    const second = await invite.issue(team, { expiresIn: "1d" });
    const third = await invite.issue(team);
    expect(first.expiresAt).toEqual(new Date("2026-12-09T11:00:00Z"));
    expect((await invite.list(team)).map((info) => info.id).sort()).toEqual(
      [first.id, second.id, third.id].sort(),
    );

    expect(await invite.revoke({ id: third.id })).toBe(1);
    expect(await invite.revoke({ id: third.id })).toBe(0);
    expect(await invite.revoke({ id: "not-a-uuid" })).toBe(0);
    expect(await invite.consume(third.token)).toEqual({ ok: false, reason: "revoked" });

    clock.advance("1h");
    expect(await invite.consume(first.token)).toEqual({ ok: false, reason: "expired" });
    const [listed] = await invite.list(team);
    expect(listed).toMatchObject({ id: second.id, kind: "token", uses: 0, maxUses: 3 });
    expect(await invite.revoke({ subject: team })).toBe(1);
    expect(await invite.list(team)).toEqual([]);
  });

  test("a token with maxUses works exactly that often, even used all at once from two pools", async () => {
    const other = database.current.connect({ max: 5 });
    const purpose = unique("invite");
    const here = tokensWith().define(purpose, { maxUses: 3 });
    const there = createTokens({
      db: other.db,
      table: tokensTable,
      secret: TEST_SECRET,
    }).define(purpose, { maxUses: 3 });
    const { token } = await here.issue(unique("team"));
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? here : there).consume(token)),
    );
    const worked = results.filter((result) => result.ok);
    expect(worked).toHaveLength(3);
    expect(worked.map((result) => result.ok && result.uses).sort()).toEqual([1, 2, 3]);
    expect(results.filter((result) => !result.ok && result.reason === "used")).toHaveLength(9);
  });

  test("used in a transaction that rolls back, a token still works; issued in one, it never existed", async () => {
    const tokens = tokensWith();
    const reset = tokens.define(unique("reset"));
    const { token } = await reset.issue(unique("user"));
    const rollback = new Error("rollback");
    let inside: unknown;
    await database.current.db
      .transaction(async (tx) => {
        inside = await reset.consume(token, { tx });
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
    expect(inside).toMatchObject({ ok: true });
    expect((await reset.consume(token)).ok).toBe(true);

    let ghost = "";
    await database.current.db
      .transaction(async (tx) => {
        ghost = (await reset.issue(unique("user"), { tx })).token;
        throw rollback;
      })
      .catch((error: unknown) => {
        if (error !== rollback) throw error;
      });
    expect(await reset.consume(ghost)).toEqual({ ok: false, reason: "not_found" });
  });

  test("tokens and codes issued under a previous secret keep working after it changes", async () => {
    const purpose = unique("reset");
    const codePurpose = unique("code");
    const old = tokensWith({ secret: OTHER_SECRET });
    const { token } = await old.define(purpose).issue("u1");
    const { code } = await old.defineCode(codePurpose).issue("u1");

    const rotated = tokensWith({ previousSecrets: [OTHER_SECRET] });
    expect((await rotated.define(purpose).consume(token)).ok).toBe(true);
    expect((await rotated.defineCode(codePurpose).consume("u1", code)).ok).toBe(true);

    // without the previous secret, they're unknown
    const { token: another } = await old.define(unique("reset")).issue("u1");
    expect(await tokensWith().define(purpose).consume(another)).toEqual({
      ok: false,
      reason: "not_found",
    });
  });
});

describe("codes", () => {
  test("a code works with its subject only, once, and wrong guesses run out", async () => {
    const tokens = tokensWith();
    const verify = tokens.defineCode<{ email: string }>(unique("email.verify"), {
      maxAttempts: 3,
    });
    const email = `${unique("ana")}@example.com`;
    const { code } = await verify.issue(email, { data: { email } });
    expect(code).toMatch(/^\d{6}$/);
    const wrong = code === "000000" ? "111111" : "000000";

    expect(await verify.consume(unique("bob"), code)).toEqual({
      ok: false,
      reason: "not_found",
      attemptsLeft: 0,
    });
    expect(await verify.consume(email, wrong)).toEqual({
      ok: false,
      reason: "wrong_code",
      attemptsLeft: 2,
    });
    expect(await verify.consume(email, ` ${code.slice(0, 3)}-${code.slice(3)} `)).toMatchObject({
      ok: true,
      subject: email,
      data: { email },
    });
    expect(await verify.consume(email, code)).toEqual({
      ok: false,
      reason: "used",
      attemptsLeft: 0,
    });

    const next = await verify.issue(email);
    const nextWrong = next.code === "000000" ? "111111" : "000000";
    expect((await verify.consume(email, nextWrong)).ok).toBe(false);
    expect(await verify.consume(email, nextWrong)).toEqual({
      ok: false,
      reason: "wrong_code",
      attemptsLeft: 1,
    });
    expect(await verify.consume(email, nextWrong)).toEqual({
      ok: false,
      reason: "too_many_attempts",
      attemptsLeft: 0,
    });
    // the right code is no use any more
    expect(await verify.consume(email, next.code)).toEqual({
      ok: false,
      reason: "too_many_attempts",
      attemptsLeft: 0,
    });
  });

  test("a new code replaces the subject's previous one", async () => {
    const clock = createTestClock("2026-12-09T10:00:00Z");
    const verify = tokensWith({ clock }).defineCode(unique("login"));
    const subject = unique("user");
    const first = await verify.issue(subject);
    clock.advance("1s");
    const second = await verify.issue(subject);
    expect(await verify.list(subject)).toMatchObject([{ id: second.id, kind: "code" }]);
    if (first.code !== second.code) {
      expect((await verify.consume(subject, first.code)).ok).toBe(false);
    }
    expect((await verify.consume(subject, second.code)).ok).toBe(true);

    const third = await verify.issue(subject);
    clock.advance("11m");
    expect(await verify.consume(subject, third.code)).toEqual({
      ok: false,
      reason: "expired",
      attemptsLeft: 0,
    });
  });

  test("guesses at the same moment can't get past maxAttempts, and the code works once", async () => {
    const other = database.current.connect({ max: 5 });
    const purpose = unique("otp");
    const here = tokensWith().defineCode(purpose, { maxAttempts: 5 });
    const there = createTokens({
      db: other.db,
      table: tokensTable,
      secret: TEST_SECRET,
    }).defineCode(purpose, { maxAttempts: 5 });
    const subject = unique("user");
    const { code } = await here.issue(subject);
    const guesses = Array.from({ length: 20 }, (_, i) => String(i).padStart(6, "9")).filter(
      (guess) => guess !== code,
    );
    const results = await Promise.all(
      guesses.map((guess, i) => (i % 2 === 0 ? here : there).consume(subject, guess)),
    );
    const counted = results.filter(
      (result) => !result.ok && (result.reason === "wrong_code" || result.attemptsLeft === 0),
    );
    expect(results.filter((result) => result.ok)).toEqual([]);
    expect(results.filter((result) => !result.ok && result.reason === "wrong_code")).toHaveLength(
      4,
    );
    expect(counted).toHaveLength(guesses.length);
    expect((await here.consume(subject, code)).ok).toBe(false);

    const fresh = await here.issue(subject);
    const all = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        (i % 2 === 0 ? here : there).consume(subject, fresh.code),
      ),
    );
    expect(all.filter((result) => result.ok)).toHaveLength(1);
  });

  test("alphanumeric codes skip look-alike characters and match in any case", async () => {
    const link = tokensWith().defineCode(unique("link"), { length: 8, alphabet: "alphanumeric" });
    const subject = unique("discord");
    const { code } = await link.issue(subject);
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
    expect((await link.consume(subject, code.toLowerCase())).ok).toBe(true);
  });
});

describe("tokens module", () => {
  test("revokeAll() revokes a subject's tokens and codes of every purpose", async () => {
    const tokens = tokensWith();
    const reset = tokens.define(unique("reset"));
    const verify = tokens.defineCode(unique("verify"));
    const subject = unique("deleted");
    const { token } = await reset.issue(subject);
    const { code } = await verify.issue(subject);
    await reset.issue(unique("someone-else"));
    expect(await tokens.revokeAll(subject)).toBe(2);
    expect(await reset.consume(token)).toEqual({ ok: false, reason: "revoked" });
    expect((await verify.consume(subject, code)).ok).toBe(false);
  });

  test("cleanup() deletes what stopped working a while ago and keeps the rest", async () => {
    const clock = createTestClock("2026-12-09T10:00:00Z");
    const tokens = tokensWith({ clock });
    const short = tokens.define(unique("short"), { expiresIn: "1m" });
    const long = tokens.define(unique("long"), { expiresIn: "30d" });
    const gone = await short.issue("u");
    const used = await long.issue("u");
    await long.consume(used.token);
    const kept = await long.issue("u");
    clock.advance("2d");
    expect(await tokens.cleanup()).toBeGreaterThanOrEqual(2);
    expect(await short.consume(gone.token)).toEqual({ ok: false, reason: "not_found" });
    expect(await long.consume(used.token)).toEqual({ ok: false, reason: "not_found" });
    expect((await long.consume(kept.token)).ok).toBe(true);
  });

  test("definitions, subjects and options are checked", async () => {
    const tokens = tokensWith();
    const purpose = unique("dup");
    tokens.define(purpose);
    expect(await codeOf(() => tokens.define(purpose))).toBe("invalid_config");
    expect(await codeOf(() => tokens.defineCode(purpose))).toBe("invalid_config");
    expect(await codeOf(() => tokens.define("has space"))).toBe("invalid_config");
    expect(await codeOf(() => tokens.define(unique("p"), { maxUses: 0 }))).toBe("invalid_config");
    expect(await codeOf(() => tokens.define(unique("p"), { expiresIn: "10ms" }))).toBe(
      "invalid_config",
    );
    expect(await codeOf(() => tokens.defineCode(unique("p"), { length: 3 }))).toBe(
      "invalid_config",
    );
    expect(
      await codeOf(() => tokens.defineCode(unique("p"), { alphabet: "hex" as "digits" })),
    ).toBe("invalid_config");
    const handle = tokens.define(unique("p"));
    const code = tokens.defineCode(unique("c"));
    expect(await codeOf(() => handle.issue(""))).toBe("invalid_argument");
    expect(await codeOf(() => handle.issue("x".repeat(501)))).toBe("invalid_argument");
    expect(await codeOf(() => handle.issue("u", { maxUses: 2.5 }))).toBe("invalid_argument");
    expect(await codeOf(() => code.issue("u", { maxUses: 2 } as never))).toBe("invalid_argument");
    expect(await codeOf(() => handle.consume(42 as never))).toBe("invalid_argument");
    expect(await codeOf(() => handle.revoke({} as never))).toBe("invalid_argument");
    expect(() =>
      createTokens({ db: database.current.db, table: jobs as never, secret: TEST_SECRET }),
    ).toThrow("tokens table");
    expect(() =>
      createTokens({ db: database.current.db, table: tokensTable, secret: "short" }),
    ).toThrow("at least 32 bytes");
  });

  test("a prefixed table in its own schema works the same", async () => {
    const reset = createTokens({
      db: database.current.db,
      table: altTokens,
      secret: TEST_SECRET,
    }).define(unique("reset"));
    const { token } = await reset.issue("u");
    expect((await reset.consume(token)).ok).toBe(true);
  });

  test("gw.tokens from createGroundwork, with the app's secret and its cleanup schedule", async () => {
    const gw = createGroundwork({
      db: database.current.db,
      tables: { tokens: tokensTable, jobs, jobSchedules },
      secret: TEST_SECRET,
    });
    const magic = gw.tokens.define(unique("magic"));
    const { token } = await magic.issue("u");
    expect((await magic.consume(token)).ok).toBe(true);
    const health = await gw.jobs.health();
    expect(health.schedules.map((schedule) => schedule.name)).toContain(
      "groundwork.tokens-cleanup",
    );

    const without = createGroundwork({ db: database.current.db, tables: {}, secret: TEST_SECRET });
    expect(await codeOf(() => without.tokens)).toBe("invalid_config");
  });
});
