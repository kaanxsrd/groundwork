import { GroundworkError } from "../internal/errors.ts";
import type { RateLimitResult, RateLimitRule } from "../rate-limit/types.ts";

/**
 * Adds headers the handler didn't set itself. Some responses (`Response.redirect()`, a proxied
 * `fetch()`) have immutable headers; those are copied first.
 */
export function withHeaders(
  response: Response,
  headers: Readonly<Record<string, string>>,
): Response {
  const missing = Object.entries(headers).filter(([name]) => !response.headers.has(name));
  if (missing.length === 0) return response;
  try {
    for (const [name, value] of missing) response.headers.set(name, value);
    return response;
  } catch {
    const copy = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    for (const [name, value] of missing) copy.headers.set(name, value);
    return copy;
  }
}

/** Checks `rule` for what a key function returned: a subject, or `{ subject, cost }`. */
export function checkHit(
  rule: RateLimitRule,
  hit: string | { readonly subject: string; readonly cost?: number | undefined },
): Promise<RateLimitResult> {
  if (typeof hit === "string") return rule.check(hit);
  if (typeof hit !== "object" || typeof hit.subject !== "string") {
    throw new GroundworkError(
      "invalid_argument",
      "A rate-limit key function must return a subject, { subject, cost }, or null.",
    );
  }
  return hit.cost === undefined
    ? rule.check(hit.subject)
    : rule.check(hit.subject, { cost: hit.cost });
}

/** The JSON 429 the rate-limit wrappers send. */
export function rateLimited(
  headers: Readonly<Record<string, string>>,
  retryAfterMs: number,
): Response {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1_000));
  return Response.json(
    {
      error: {
        code: "rate_limited",
        message: `Too many requests. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`,
      },
    },
    { status: 429, headers: { "Cache-Control": "no-store", ...headers } },
  );
}
