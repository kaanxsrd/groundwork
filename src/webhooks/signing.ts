import { randomBytes } from "node:crypto";
import { hmacSha256, timingSafeEqual } from "../internal/crypto.ts";
import { parseDuration } from "../internal/duration.ts";
import { GroundworkError } from "../internal/errors.ts";
import type { VerifyWebhookOptions, WebhookVerifyResult } from "./types.ts";

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** The specification's range for a secret's length. */
const MIN_SECRET_BYTES = 24;
const MAX_SECRET_BYTES = 64;

/**
 * A new endpoint secret: `whsec_` and 32 random bytes in base64, the Standard Webhooks format.
 * Show it to the endpoint's owner once and store it encrypted.
 */
export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

/** The key bytes of a `whsec_…` secret. The prefix is optional, as in other Standard Webhooks libraries. */
export function secretKey(secret: unknown): Buffer {
  const text = typeof secret === "string" ? secret.replace(/^whsec_/, "") : "";
  const key = BASE64.test(text) && text.length % 4 === 0 ? Buffer.from(text, "base64") : null;
  if (key === null || key.length < MIN_SECRET_BYTES || key.length > MAX_SECRET_BYTES) {
    throw new GroundworkError(
      "invalid_argument",
      `A webhook secret must be "whsec_" and ${MIN_SECRET_BYTES} to ${MAX_SECRET_BYTES} bytes in base64; generateWebhookSecret() makes one.`,
    );
  }
  return key;
}

/** The key bytes of one secret or a list of 1 to 10, as an endpoint gives them. */
export function secretKeys(secret: unknown): Buffer[] {
  const list = typeof secret === "string" ? [secret] : Array.isArray(secret) ? secret : [];
  if (list.length === 0 || list.length > 10) {
    throw new GroundworkError("invalid_argument", "Give 1 to 10 webhook secrets.");
  }
  return list.map(secretKey);
}

/** The `webhook-signature` header for one message: `v1,<signature>` per secret, space-separated. */
export function signWebhook(options: {
  readonly id: string;
  /** Unix seconds: the `webhook-timestamp` header. */
  readonly timestamp: number;
  readonly body: string;
  readonly secret: string | readonly string[];
}): string {
  if (typeof options.id !== "string" || options.id === "" || options.id.includes(".")) {
    // The signed text is id.timestamp.body: an id with a dot could be read two ways.
    throw new GroundworkError(
      "invalid_argument",
      "A webhook id is a non-empty string without dots.",
    );
  }
  const signed = `${options.id}.${options.timestamp}.${options.body}`;
  return secretKeys(options.secret)
    .map((key) => `v1,${hmacSha256(key, signed).toString("base64")}`)
    .join(" ");
}

function header(headers: VerifyWebhookOptions["headers"], name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name) ?? undefined;
  }
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() !== name) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.join(" ");
  }
  return undefined;
}

/**
 * Checks a webhook request signed the Standard Webhooks way, by groundwork or anyone else: the
 * signature over the id, the timestamp and the raw body, and the timestamp within `tolerance`.
 *
 * ```ts
 * const result = verifyWebhook({ secret: process.env.WEBHOOK_SECRET, headers: request.headers, body: await request.text() });
 * if (!result.ok) return new Response(null, { status: 401 });
 * ```
 */
export function verifyWebhook(options: VerifyWebhookOptions): WebhookVerifyResult {
  const keys = secretKeys(options.secret);
  const toleranceMs = parseDuration(options.tolerance ?? "5m", { label: "tolerance", minMs: 1000 });
  const id = header(options.headers, "webhook-id");
  const stamp = header(options.headers, "webhook-timestamp");
  const signatures = header(options.headers, "webhook-signature");
  if (!id || !stamp || !signatures) return { ok: false, reason: "missing_headers" };
  if (!/^\d{1,12}$/.test(stamp)) return { ok: false, reason: "invalid_timestamp" };
  const timestamp = new Date(Number(stamp) * 1000);
  const nowMs = (options.now ?? new Date()).getTime();
  if (Math.abs(nowMs - timestamp.getTime()) > toleranceMs) {
    return { ok: false, reason: "timestamp_out_of_range" };
  }
  const body =
    typeof options.body === "string" ? options.body : Buffer.from(options.body).toString("utf8");
  const signed = `${id}.${stamp}.${body}`;
  const expected = keys.map((key) => hmacSha256(key, signed).toString("base64"));
  // Compare every pair, so the time taken doesn't depend on which one matched.
  let matched = false;
  for (const part of signatures.split(" ")) {
    const [version, signature] = part.split(",", 2);
    if (version !== "v1" || !signature) continue;
    for (const candidate of expected) {
      if (timingSafeEqual(candidate, signature)) matched = true;
    }
  }
  if (!matched) return { ok: false, reason: "invalid_signature" };
  try {
    return { ok: true, id, timestamp, payload: JSON.parse(body) };
  } catch {
    return { ok: false, reason: "invalid_body" };
  }
}
