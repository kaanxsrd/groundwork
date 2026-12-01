import { describe, expect, test } from "bun:test";
import { isGroundworkError } from "../../src/internal/errors.ts";
import { generateWebhookSecret, signWebhook, verifyWebhook } from "../../src/webhooks/index.ts";

// The example from the Standard Webhooks specification.
const SPEC = {
  secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
  id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
  timestamp: 1614265330,
  body: '{"test": 2432232314}',
  signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
};
const AT = new Date(SPEC.timestamp * 1000);

function headersFor(signature: string, id = SPEC.id, timestamp = String(SPEC.timestamp)) {
  return new Headers({
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signature,
  });
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return isGroundworkError(error) ? error.code : `not a GroundworkError: ${String(error)}`;
  }
  return undefined;
}

describe("webhook signing", () => {
  test("signs the specification's example to its signature", () => {
    expect(signWebhook(SPEC)).toBe(SPEC.signature);
    // The whsec_ prefix is optional.
    expect(signWebhook({ ...SPEC, secret: SPEC.secret.slice(6) })).toBe(SPEC.signature);
  });

  test("verifies it, from Headers or from Node's header object", () => {
    expect(
      verifyWebhook({
        secret: SPEC.secret,
        headers: headersFor(SPEC.signature),
        body: SPEC.body,
        now: AT,
      }),
    ).toEqual({ ok: true, id: SPEC.id, timestamp: AT, payload: { test: 2432232314 } });
    const node = {
      "Webhook-Id": SPEC.id,
      "webhook-timestamp": String(SPEC.timestamp),
      "webhook-signature": [SPEC.signature],
      host: "example.com",
    };
    expect(
      verifyWebhook({
        secret: SPEC.secret,
        headers: node,
        body: new TextEncoder().encode(SPEC.body),
        now: AT,
      }).ok,
    ).toBe(true);
  });

  test("several secrets sign with each, and any one verifies", () => {
    const next = generateWebhookSecret();
    const both = signWebhook({ ...SPEC, secret: [SPEC.secret, next] });
    expect(both.split(" ")).toEqual([SPEC.signature, expect.stringMatching(/^v1,/)]);
    for (const secret of [SPEC.secret, next, [next, SPEC.secret]]) {
      expect(
        verifyWebhook({ secret, headers: headersFor(both), body: SPEC.body, now: AT }).ok,
      ).toBe(true);
    }
  });

  test("refuses what doesn't match", () => {
    const verify = (headers: Headers, body = SPEC.body, now = AT, secret = SPEC.secret) =>
      verifyWebhook({ secret, headers, body, now });
    expect(verify(headersFor(SPEC.signature), '{"test": 2432232315}')).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
    expect(verify(headersFor(SPEC.signature, "msg_other"))).toMatchObject({
      reason: "invalid_signature",
    });
    expect(
      verify(headersFor(SPEC.signature), SPEC.body, AT, generateWebhookSecret()),
    ).toMatchObject({
      reason: "invalid_signature",
    });
    expect(verify(headersFor("v2,abc v1"))).toMatchObject({ reason: "invalid_signature" });
    expect(verify(new Headers({ "webhook-id": SPEC.id }))).toMatchObject({
      reason: "missing_headers",
    });
    expect(verify(headersFor(SPEC.signature, SPEC.id, "soon"))).toMatchObject({
      reason: "invalid_timestamp",
    });
    expect(
      verify(headersFor(SPEC.signature), SPEC.body, new Date(AT.getTime() + 301_000)),
    ).toMatchObject({
      reason: "timestamp_out_of_range",
    });
    expect(
      verify(headersFor(SPEC.signature), SPEC.body, new Date(AT.getTime() - 301_000)),
    ).toMatchObject({
      reason: "timestamp_out_of_range",
    });
    const bad = "not json";
    const signed = signWebhook({ ...SPEC, body: bad });
    expect(verify(headersFor(signed), bad)).toMatchObject({ reason: "invalid_body" });
  });

  test("ids with a dot are refused, as the signed text is id.timestamp.body", () => {
    expect(codeOf(() => signWebhook({ ...SPEC, id: "evt.1764590000" }))).toBe("invalid_argument");
  });

  test("secrets are base64 of 24 to 64 bytes", () => {
    const secret = generateWebhookSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    const sixteen = `whsec_${Buffer.alloc(16, 1).toString("base64")}`;
    const twentyFour = `whsec_${Buffer.alloc(24, 1).toString("base64")}`;
    expect(signWebhook({ ...SPEC, secret: twentyFour })).toMatch(/^v1,/);
    for (const bad of [
      sixteen,
      "",
      "whsec_",
      "whsec_short",
      "whsec_not base64!!",
      `whsec_${"A".repeat(100)}`,
      42,
    ]) {
      expect(codeOf(() => signWebhook({ ...SPEC, secret: bad as string }))).toBe(
        "invalid_argument",
      );
    }
    expect(codeOf(() => signWebhook({ ...SPEC, secret: [] }))).toBe("invalid_argument");
  });
});
