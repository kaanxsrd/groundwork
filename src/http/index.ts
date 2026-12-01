/**
 * `@vantedev/groundwork/http`: API keys, rate limits, idempotency and a jobs trigger for any server
 * built on the Web `Request` and `Response`: `Bun.serve`, `Deno.serve`, Hono (`c.req.raw`),
 * Elysia, or Node with a Fetch adapter. For Next.js route handlers, `@vantedev/groundwork/next`
 * types the route context for you.
 *
 * ```ts
 * import { createHttpHelpers, jobsRoute } from "@vantedev/groundwork/http";
 *
 * const { withApiKey, withRateLimit } = createHttpHelpers(gw);
 * const perKey = gw.rateLimit.rule({ name: "api:writes", limit: 30, window: "1m" });
 *
 * Bun.serve({
 *   routes: {
 *     "/v1/reminders": {
 *       POST: withApiKey(["reminders:write"], withRateLimit(perKey, (_request, { apiKey }) => apiKey.id,
 *         async (request, { apiKey }) => Response.json(await createReminder(apiKey, await request.json()))),
 *       ),
 *     },
 *     "/internal/jobs": jobsRoute(gw, { secret: () => process.env.CRON_SECRET ?? "" }),
 *   },
 * });
 * ```
 *
 * @module @vantedev/groundwork/http
 */
export { type ClientIpOptions, getClientIp, type TrustProxy } from "../next/client-ip.ts";
export { type JobsRouteOptions, jobsRoute } from "../next/jobs-route.ts";
export type { ApiKeyContext, RateLimitSubject } from "../next/route-helpers.ts";
export {
  createHttpHelpers,
  type HttpHandler,
  type HttpHelperModules,
  type HttpHelpers,
  type HttpHelpersOptions,
  type HttpIdempotencyOptions,
  type HttpRoute,
} from "./helpers.ts";
