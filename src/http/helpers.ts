import type { ApiKeys } from "../api-keys/types.ts";
import type { HandleOptions, Idempotency } from "../idempotency/types.ts";
import { GroundworkError } from "../internal/errors.ts";
import { clientIpFrom, resolveTrustProxy, type TrustProxy } from "../next/client-ip.ts";
import { checkHit, rateLimited, withHeaders } from "../next/response.ts";
import type { ApiKeyContext, RateLimitSubject } from "../next/route-helpers.ts";
import type { RateLimitRule } from "../rate-limit/types.ts";

/**
 * A request handler. `extras` holds what the wrappers around it found: `apiKey` inside
 * `withApiKey`, or whatever a plain object passed to the outermost wrapper carried.
 */
// biome-ignore lint/complexity/noBannedTypes: {} is "no extras yet", which TExtras builds on.
export type HttpHandler<TExtras extends object = {}> = (
  request: Request,
  extras: TExtras,
) => Response | Promise<Response>;

/**
 * What the wrappers return: a handler for `Bun.serve`, `Deno.serve`, Hono (`c.req.raw`) or any
 * server that speaks `Request` and `Response`. A second argument reaches the handler's `extras`
 * only when it's a plain object, so Bun's `server` or a framework's context isn't copied in.
 */
// biome-ignore lint/complexity/noBannedTypes: see HttpHandler.
export type HttpRoute<TExtras extends object = {}> = (
  request: Request,
  extras?: TExtras,
) => Promise<Response>;

/** The modules the helpers use: pass `gw` from `createGroundwork`, or your own modules. */
export interface HttpHelperModules<TScope extends string = string> {
  readonly apiKeys?: ApiKeys<TScope> | undefined;
  readonly idempotency?: Idempotency | undefined;
}

export interface HttpHelpersOptions {
  /** Where the client's IP comes from, for API-key allowlists and `clientIp()`. Defaults to `"none"`. */
  readonly trustProxy?: TrustProxy | undefined;
}

export interface HttpIdempotencyOptions<TExtras extends object>
  extends Omit<HandleOptions, "scope"> {
  /** Whose keys these are, or a function that works it out from the request. */
  readonly scope: string | ((request: Request, extras: TExtras) => string | Promise<string>);
}

export interface HttpHelpers<TScope extends string> {
  /**
   * Requires an API key with every scope in `scopes`. Failures get the JSON 401, 403 or 429 from
   * `verify`; the key reaches the handler as `extras.apiKey`, and its rate-limit headers are added
   * to the response. Wrappers nested inside see `apiKey` too.
   */
  withApiKey(scopes: readonly TScope[], handler: HttpHandler<ApiKeyContext<TScope>>): HttpRoute;
  /**
   * With extras a wrapper outside this one adds. (A separate overload, so that nested wrappers'
   * types are inferred on TypeScript 5.9 too.)
   */
  withApiKey<TExtras extends object>(
    scopes: readonly TScope[],
    handler: HttpHandler<TExtras & ApiKeyContext<TScope>>,
  ): HttpRoute<TExtras>;
  /**
   * Checks `rule` for the subject `key` returns (`null` lets the request through unlimited).
   * Over the limit: a JSON 429 with `Retry-After` and `RateLimit` headers. Otherwise the
   * rate-limit headers are added to the handler's response.
   */
  // biome-ignore lint/complexity/noBannedTypes: see HttpHandler.
  withRateLimit<TExtras extends object = {}>(
    rule: RateLimitRule,
    key: (
      request: Request,
      extras: TExtras,
    ) => RateLimitSubject | null | undefined | Promise<RateLimitSubject | null | undefined>,
    handler: HttpHandler<TExtras>,
  ): HttpRoute<TExtras>;
  /** Makes the handler safe to retry with an `Idempotency-Key` header. See `Idempotency.handle`. */
  // biome-ignore lint/complexity/noBannedTypes: see HttpHandler.
  withIdempotency<TExtras extends object = {}>(
    options: HttpIdempotencyOptions<TExtras>,
    handler: HttpHandler<TExtras>,
  ): HttpRoute<TExtras>;
  /** The client's IP, from the header `trustProxy` names, or `null`. */
  clientIp(input: Request | Headers): string | null;
}

/** A plain object (an object literal), not a class instance such as Bun's `server`. */
function plainExtras(value: unknown): object {
  if (value === null || typeof value !== "object") return {};
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? value : {};
}

/**
 * The same wrappers as `@vantedev/groundwork/next`, for any server built on `Request` and
 * `Response`. Create them once:
 *
 * ```ts
 * const { withApiKey, withRateLimit, withIdempotency } = createHttpHelpers(gw, {
 *   trustProxy: { header: "x-forwarded-for", hops: 1 },
 * });
 *
 * Bun.serve({
 *   routes: {
 *     "/v1/giveaways": {
 *       POST: withApiKey(["giveaways:write"], async (request, { apiKey }) =>
 *         Response.json(await startGiveaway(apiKey.ownerId, await request.json()), { status: 201 }),
 *       ),
 *     },
 *   },
 * });
 * ```
 */
export function createHttpHelpers<TScope extends string = string>(
  modules: HttpHelperModules<TScope>,
  options: HttpHelpersOptions = {},
): HttpHelpers<TScope> {
  if (typeof modules !== "object" || modules === null) {
    throw new GroundworkError(
      "invalid_config",
      "createHttpHelpers needs your groundwork instance: createHttpHelpers(gw).",
    );
  }
  const source = resolveTrustProxy(options?.trustProxy);
  const clientIp = (input: Request | Headers): string | null =>
    clientIpFrom(input instanceof Headers ? input : input.headers, source);

  // Read lazily: gw.apiKeys throws when API keys aren't configured, and that should only matter
  // to routes that use them.
  const apiKeys = (): ApiKeys<TScope> => {
    const value = modules.apiKeys;
    if (value === undefined) {
      throw new GroundworkError("invalid_config", "withApiKey needs gw.apiKeys to be configured.");
    }
    return value;
  };
  const idempotency = (): Idempotency => {
    const value = modules.idempotency;
    if (value === undefined) {
      throw new GroundworkError(
        "invalid_config",
        "withIdempotency needs gw.idempotency: export the idempotencyKeys table and pass it in tables.",
      );
    }
    return value;
  };

  // The overloads differ only in how extras are typed, so one implementation serves both.
  function withApiKey(
    scopes: readonly TScope[],
    handler: HttpHandler<ApiKeyContext<TScope>>,
  ): HttpRoute<object> {
    if (!Array.isArray(scopes) || typeof handler !== "function") {
      throw new GroundworkError(
        "invalid_argument",
        "withApiKey(scopes, handler) needs an array of scopes and a handler.",
      );
    }
    const required = [...scopes];
    return async (request, extras) => {
      const auth = await apiKeys().verify(request, { scopes: required, ip: clientIp(request) });
      if (!auth.ok) return auth.response;
      const response = await handler(request, {
        ...plainExtras(extras),
        apiKey: auth.key,
      } as never);
      return withHeaders(response, auth.headers);
    };
  }

  return {
    clientIp,

    withApiKey: withApiKey as HttpHelpers<TScope>["withApiKey"],

    withRateLimit(rule, key, handler) {
      if (
        typeof rule?.check !== "function" ||
        typeof key !== "function" ||
        typeof handler !== "function"
      ) {
        throw new GroundworkError(
          "invalid_argument",
          "withRateLimit(rule, key, handler) needs a rule from gw.rateLimit.rule(), a key function and a handler.",
        );
      }
      return async (request, extras) => {
        const passed = plainExtras(extras) as never;
        const hit = await key(request, passed);
        if (hit === null || hit === undefined) return handler(request, passed);
        const result = await checkHit(rule, hit);
        if (!result.allowed) return rateLimited(result.headers, result.retryAfterMs);
        return withHeaders(await handler(request, passed), result.headers);
      };
    },

    withIdempotency(idempotencyOptions, handler) {
      if (
        typeof idempotencyOptions !== "object" ||
        idempotencyOptions === null ||
        typeof handler !== "function"
      ) {
        throw new GroundworkError(
          "invalid_argument",
          "withIdempotency(options, handler) needs options with a scope, and a handler.",
        );
      }
      const { scope, ...rest } = idempotencyOptions;
      return async (request, extras) => {
        const passed = plainExtras(extras) as never;
        const resolved = typeof scope === "function" ? await scope(request, passed) : scope;
        return idempotency().handle(request, { ...rest, scope: resolved }, () =>
          handler(request, passed),
        );
      };
    },
  };
}
