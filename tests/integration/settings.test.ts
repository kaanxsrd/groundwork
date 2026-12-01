import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { createGroundwork } from "../../src/index.ts";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { createSettings, type SettingsChange } from "../../src/settings/index.ts";
import { auditLog, settings as settingsTable } from "../fixtures/schema.ts";
import { useTestDatabase } from "../support/database.ts";
import { recordingLogger, TEST_SECRET, unique } from "../support/rate-limit-conformance.ts";

const database = useTestDatabase();

const GuildSettings = z.object({
  prefix: z.string().min(1).max(5),
  modRoles: z.array(z.string()),
  welcome: z.object({ enabled: z.boolean(), channel: z.string().nullable() }),
});
const DEFAULTS = {
  prefix: "!",
  modRoles: [] as string[],
  welcome: { enabled: false, channel: null },
};

function settingsWith(onChange?: (change: SettingsChange) => void) {
  return createSettings({ db: database.current.db, table: settingsTable, onChange });
}

async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
  } catch (error) {
    return isGroundworkError(error) ? error.code : `not a GroundworkError: ${String(error)}`;
  }
  return undefined;
}

describe("settings", () => {
  test("defaults until something is stored, then deep merges; null clears, arrays replace", async () => {
    const guild = settingsWith().define(unique("guild"), {
      schema: GuildSettings,
      defaults: DEFAULTS,
    });
    expect(await guild.get("g1")).toEqual(DEFAULTS);
    expect(await guild.record("g1")).toMatchObject({
      version: 0,
      updatedAt: null,
      updatedBy: null,
    });

    expect(
      await guild.patch(
        "g1",
        { welcome: { enabled: true }, modRoles: ["a", "b"] },
        { actor: { type: "user", id: 7 } },
      ),
    ).toEqual({ prefix: "!", modRoles: ["a", "b"], welcome: { enabled: true, channel: null } });
    expect(await guild.patch("g1", { modRoles: ["c"], prefix: "?" })).toMatchObject({
      prefix: "?",
      modRoles: ["c"],
    });
    expect(await guild.patch("g1", { prefix: null })).toMatchObject({ prefix: "!" });
    const record = await guild.record("g1");
    expect(record).toMatchObject({ version: 3, updatedBy: "system" });
    expect(record.value.welcome.enabled).toBe(true);
    // Other scopes are untouched.
    expect(await guild.get("g2")).toEqual(DEFAULTS);
  });

  test("a change the schema refuses throws and stores nothing", async () => {
    const guild = settingsWith().define(unique("guild"), {
      schema: GuildSettings,
      defaults: DEFAULTS,
    });
    expect(await codeOf(() => guild.patch("g1", { prefix: "toolong!" }))).toBe("invalid_argument");
    expect(await codeOf(() => guild.patch("g1", { welcome: { enabled: "yes" as never } }))).toBe(
      "invalid_argument",
    );
    expect(await guild.record("g1")).toMatchObject({ version: 0 });
  });

  test("set replaces the stored settings, and reset brings back the defaults", async () => {
    const guild = settingsWith().define(unique("guild"), {
      schema: GuildSettings,
      defaults: DEFAULTS,
    });
    await guild.patch("g1", { prefix: "?", modRoles: ["x"] });
    expect(
      await guild.set("g1", {
        prefix: "$",
        modRoles: [],
        welcome: { enabled: false, channel: "c1" },
      }),
    ).toEqual({ prefix: "$", modRoles: [], welcome: { enabled: false, channel: "c1" } });
    expect(await guild.reset("g1")).toBe(true);
    expect(await guild.get("g1")).toEqual(DEFAULTS);
    expect(await guild.reset("g1")).toBe(false);
  });

  test("a stale version is a conflict; concurrent patches without one are all kept", async () => {
    const plain = settingsWith().define(unique("flags"), {
      defaults: {} as Record<string, boolean>,
    });
    await plain.patch("s", { a: true });
    const { version } = await plain.record("s");
    await plain.patch("s", { b: true });
    expect(await codeOf(() => plain.patch("s", { c: true }, { version }))).toBe("conflict");

    const outcomes = await Promise.all(
      Array.from({ length: 20 }, (_, n) =>
        plain.patch("s", { [`k${n}`]: true }).then(
          () => "kept",
          (error) => (isGroundworkError(error) ? error.code : String(error)),
        ),
      ),
    );
    const after = await plain.get("s");
    // Every patch that resolved is in the result: none was overwritten by another.
    outcomes.forEach((outcome, n) => {
      expect([outcome, after[`k${n}`] === true]).toEqual(
        outcome === "kept" ? ["kept", true] : ["conflict", false],
      );
    });
    expect(outcomes.filter((outcome) => outcome === "kept").length).toBeGreaterThanOrEqual(18);
    expect(after.a && after.b).toBe(true);
  });

  test("a change in a rolled-back transaction leaves nothing behind", async () => {
    const guild = settingsWith().define(unique("guild"), {
      schema: GuildSettings,
      defaults: DEFAULTS,
    });
    await database.current.db
      .transaction(async (tx) => {
        await guild.patch("g1", { prefix: "?" }, { tx });
        throw new Error("roll back");
      })
      .catch(() => {});
    expect(await guild.get("g1")).toEqual(DEFAULTS);
  });

  test("onChange gets every change with before and after, and the cache follows local changes", async () => {
    const changes: SettingsChange[] = [];
    const namespace = unique("guild");
    const guild = settingsWith((change) => changes.push(change)).define(namespace, {
      schema: GuildSettings,
      defaults: DEFAULTS,
      cache: "1m",
    });
    await guild.patch("g1", { prefix: "?" }, { actor: { type: "user", id: 7 } });
    expect(changes[0]).toMatchObject({
      type: "update",
      namespace,
      scope: "g1",
      version: 1,
      actor: { type: "user", id: 7 },
    });
    expect(changes[0]?.before).toMatchObject({ prefix: "!" });
    expect(changes[0]?.after).toMatchObject({ prefix: "?" });
    expect(await guild.get("g1")).toMatchObject({ prefix: "?" });

    // Another process changes it: this one's cache keeps the old value until invalidated.
    const elsewhere = settingsWith().define(namespace, {
      schema: GuildSettings,
      defaults: DEFAULTS,
    });
    await elsewhere.patch("g1", { prefix: "$" });
    expect(await guild.get("g1")).toMatchObject({ prefix: "?" });
    guild.invalidate("g1");
    expect(await guild.get("g1")).toMatchObject({ prefix: "$" });
    await guild.reset("g1");
    expect(changes.map((change) => change.type)).toEqual(["update", "reset"]);
  });

  test("stored settings the schema no longer accepts are reported, and a patch or reset fixes them", async () => {
    const namespace = unique("guild");
    const loose = settingsWith().define(namespace, { defaults: { prefix: "!" } });
    await loose.patch("g1", { prefix: "far too long" });
    await loose.patch("g2", { prefix: "far too long" });
    const changes: SettingsChange[] = [];
    const strict = settingsWith((change) => changes.push(change)).define(namespace, {
      schema: GuildSettings,
      defaults: DEFAULTS,
    });
    expect(await codeOf(() => strict.get("g1"))).toBe("invalid_config");
    expect(await strict.patch("g1", { prefix: "?" })).toEqual({ ...DEFAULTS, prefix: "?" });
    expect(await strict.reset("g2")).toBe(true);
    expect(await strict.get("g2")).toEqual(DEFAULTS);
    expect(changes.map((change) => (change.before as { prefix: string }).prefix)).toEqual([
      "far too long",
      "far too long",
    ]);
  });

  test("a version from before a reset is stale after it", async () => {
    const flags = settingsWith().define(unique("flags"), { defaults: { mode: "a" } });
    await flags.patch("s", { mode: "x" });
    const { version } = await flags.record("s"); // a form opened now
    expect(await flags.reset("s")).toBe(true);
    await flags.patch("s", { mode: "b" }); // someone else's change after the reset
    expect(await codeOf(() => flags.set("s", { mode: "c" }, { version }))).toBe("conflict");
    expect(await flags.get("s")).toEqual({ mode: "b" });
    expect((await flags.record("s")).version).toBe(version + 2);
    // A reset of settings already at their defaults changes nothing.
    await flags.reset("s");
    expect(await flags.reset("s")).toBe(false);
  });

  test("results never share objects with the defaults, the cache or each other", async () => {
    const plain = settingsWith().define(unique("plain"), {
      defaults: { modRoles: [] as string[], welcome: { enabled: false } },
    });
    (await plain.get("a")).modRoles.push("role-of-a");
    (await plain.get("a")).welcome.enabled = true;
    expect(await plain.get("b")).toEqual({ modRoles: [], welcome: { enabled: false } });

    const cached = settingsWith().define(unique("cached"), {
      schema: GuildSettings,
      defaults: DEFAULTS,
      cache: "1m",
    });
    await cached.patch("g", { modRoles: ["x"] });
    (await cached.get("g")).modRoles.push("not stored");
    expect((await cached.get("g")).modRoles).toEqual(["x"]);
  });

  test("a read that started before a change or an invalidate doesn't cache what it read", async () => {
    let hold: Promise<void> | null = null;
    let release = () => {};
    let ran = () => {};
    // Resolves once the held read's query has run: a driver can send it later than it was
    // called (node-postgres waits for a pooled connection), so the test waits for it.
    let readRan: Promise<void> = Promise.resolve();
    const slow = {
      async execute(query: Parameters<typeof database.current.db.execute>[0]) {
        // The call that starts first is the one held, after its query ran.
        const waiting = hold;
        hold = null;
        const result = await database.current.db.execute(query);
        if (waiting) {
          ran();
          await waiting;
        }
        return result;
      },
    };
    const holdNextRead = () => {
      readRan = new Promise((resolve) => {
        ran = resolve;
      });
      hold = new Promise((resolve) => {
        release = resolve;
      });
    };
    const namespace = unique("raced");
    const settings = createSettings({ db: slow, table: settingsTable });
    const guild = settings.define(namespace, { defaults: { prefix: "!" }, cache: "1m" });

    holdNextRead();
    const early = guild.get("g"); // reads "!", then waits
    await readRan;
    await guild.patch("g", { prefix: "?" });
    release();
    expect(await early).toEqual({ prefix: "!" });
    expect(await guild.get("g")).toEqual({ prefix: "?" });

    const elsewhere = settingsWith().define(namespace, { defaults: { prefix: "!" } });
    guild.invalidate();
    holdNextRead();
    const before = guild.get("g"); // reads "?", then waits
    await readRan;
    await elsewhere.patch("g", { prefix: "$" });
    guild.invalidate("g"); // the other process told us
    release();
    expect(await before).toEqual({ prefix: "?" });
    expect(await guild.get("g")).toEqual({ prefix: "$" });
  });

  test("an actor the audit log would refuse is refused before anything is stored", async () => {
    const guild = settingsWith().define(unique("actor"), { defaults: { prefix: "!" } });
    for (const actor of [
      { type: "" },
      { type: "user", id: "a\u0000b" },
      { type: "user", id: {} },
    ]) {
      expect(await codeOf(() => guild.patch("g", { prefix: "?" }, { actor: actor as never }))).toBe(
        "invalid_argument",
      );
    }
    expect((await guild.record("g")).version).toBe(0);
  });

  test("bad definitions and arguments are refused", async () => {
    const settings = settingsWith();
    const namespace = unique("dup");
    settings.define(namespace, { defaults: {} });
    for (const define of [
      () => settings.define(namespace, { defaults: {} }),
      () => settings.define("has space", { defaults: {} }),
      () => settings.define(unique("x"), { defaults: [] as never }),
      () => settings.define(unique("x"), { defaults: {}, cache: "soon" as never }),
      () => settings.define(unique("x"), { defaults: {}, schema: {} } as never),
    ]) {
      expect(await codeOf(define)).toBe("invalid_config");
    }
    const ok = settings.define(unique("ok"), { defaults: { a: 1 } });
    for (const call of [
      () => ok.get(""),
      () => ok.get("a\u0000b"),
      () => ok.patch("s", [] as never),
      () => ok.patch("s", { a: 2 }, { version: -1 }),
    ]) {
      expect(await codeOf(call)).toBe("invalid_argument");
    }
  });
});

describe("gw.settings and the audit log", () => {
  test("changes are recorded when audit.actions declares settings.update", async () => {
    const gw = createGroundwork({
      db: database.current.db,
      tables: { auditLog, settings: settingsTable },
      secret: TEST_SECRET,
      logger: recordingLogger(),
      audit: { actions: ["settings.update", "settings.reset"] },
    });
    const namespace = unique("guild");
    const guild = gw.settings.define(namespace, { defaults: { prefix: "!" } });
    await guild.patch("g1", { prefix: "?" }, { actor: { type: "user", id: "u1" } });
    await guild.reset("g1", { actor: { type: "user", id: "u1" } });
    const { entries } = await gw.audit.query({
      entity: { type: "settings", id: `${namespace}:g1` },
    });
    expect(entries.map((entry) => [entry.action, entry.actor.id])).toEqual([
      ["settings.reset", "u1"],
      ["settings.update", "u1"],
    ]);
    expect(entries[1]?.changes).toEqual({ prefix: ["!", "?"] });
  });

  test("without it nothing is recorded, and entityTypes without settings is refused", async () => {
    const quiet = createGroundwork({
      db: database.current.db,
      tables: { auditLog, settings: settingsTable },
      secret: TEST_SECRET,
      audit: { actions: ["other.thing"] },
    });
    const namespace = unique("guild");
    await quiet.settings.define(namespace, { defaults: { a: 1 } }).patch("g1", { a: 2 });
    const recorded = await quiet.audit.query({
      entity: { type: "settings", id: `${namespace}:g1` },
    });
    expect(recorded.entries).toEqual([]);

    const strict = createGroundwork({
      db: database.current.db,
      tables: { auditLog, settings: settingsTable },
      secret: TEST_SECRET,
      audit: { actions: ["settings.update"], entityTypes: ["post"] },
    });
    expect(await codeOf(() => strict.settings)).toBe("invalid_config");

    // Declaring the action without the audit table is a configuration error, not silence.
    const tableless = createGroundwork({
      db: database.current.db,
      tables: { settings: settingsTable },
      secret: TEST_SECRET,
      audit: { actions: ["settings.update"] },
    });
    expect(await codeOf(() => tableless.settings)).toBe("invalid_config");
  });
});
