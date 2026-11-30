import { describe, expect, test } from "bun:test";
import { pgCode, pgMessage, rowsOf } from "../../src/internal/db.ts";

describe("pgCode", () => {
  const wrapped = (cause: unknown) => Object.assign(new Error("Failed query: select …"), { cause });

  test("finds the SQLSTATE from postgres-js and pg, plain or wrapped by Drizzle", () => {
    const driverError = Object.assign(new Error("duplicate key"), { code: "23505" });
    expect(pgCode(driverError)).toBe("23505");
    expect(pgCode(wrapped(driverError))).toBe("23505");
    expect(pgMessage(wrapped(driverError))).toBe("duplicate key");
  });

  test("finds it in errno for Bun.SQL, whose code is its own kind of error", () => {
    const bunError = Object.assign(new Error('column "claims" does not exist'), {
      name: "PostgresError",
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "42703",
    });
    expect(pgCode(bunError)).toBe("42703");
    expect(pgCode(wrapped(bunError))).toBe("42703");
    expect(pgMessage(wrapped(bunError))).toBe('column "claims" does not exist');
  });

  test("ignores codes that aren't SQLSTATEs, such as a connection error's", () => {
    expect(pgCode(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))).toBeUndefined();
    expect(pgCode(null)).toBeUndefined();
    expect(pgCode("text")).toBeUndefined();
  });
});

describe("rowsOf", () => {
  test("takes postgres-js arrays and node-postgres { rows } as they are", () => {
    const rows = [{ used_at: 1, id: "a" }];
    expect(rowsOf(rows)).toBe(rows);
    expect(rowsOf({ rows })).toBe(rows);
    expect(rowsOf([])).toEqual([]);
  });

  test("undoes postgres-js's camel, pascal and kebab column transforms", () => {
    const expected = [{ used_at: 1, expires_at: 2, id: "a" }];
    expect(rowsOf([{ usedAt: 1, expiresAt: 2, id: "a" }])).toEqual(expected);
    expect(rowsOf([{ UsedAt: 1, ExpiresAt: 2, Id: "a" }])).toEqual(expected);
    expect(rowsOf([{ "used-at": 1, "expires-at": 2, id: "a" }])).toEqual(expected);
  });

  test("leaves values alone, JSON text included", () => {
    expect(rowsOf([{ recordText: '{"orderId":1}' }])).toEqual([{ record_text: '{"orderId":1}' }]);
  });

  test("refuses anything else", () => {
    expect(() => rowsOf(null)).toThrow(TypeError);
    expect(() => rowsOf({ count: 1 })).toThrow(TypeError);
  });
});
