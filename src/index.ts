/**
 * groundwork: Postgres-only, Drizzle-native building blocks for rate limiting, audit logs,
 * scoped API keys, background jobs and idempotency keys.
 *
 * ```ts
 * import { createGroundwork } from "@vantedev/groundwork";
 * import * as tables from "./db/schema/groundwork";
 *
 * export const gw = createGroundwork({
 *   db,
 *   tables,
 *   secret: env.GROUNDWORK_SECRET,
 *   audit: { actions: ["post.create", "post.update"] },
 *   apiKeys: { namespace: "vnt", scopes: { "posts:read": "Read posts" } },
 * });
 * const loginLimit = gw.rateLimit.rule({ name: "login:ip", limit: 5, window: "15m" });
 * await gw.audit.record({ actor: { type: "system" }, action: "post.create" });
 * const auth = await gw.apiKeys.verify(request, { scopes: ["posts:read"] });
 * return gw.idempotency.handle(request, { scope: `apikey:${auth.key.id}` }, () => createPost());
 * ```
 *
 * @module @vantedev/groundwork
 */
import { createApiKeys } from "./api-keys/api-keys.ts";
import {
  API_KEY_AUDIT_ACTIONS,
  type ApiKeyAuditAction,
  apiKeyAuditEvent,
} from "./api-keys/audit.ts";
import type { ApiKeyEvent, ApiKeyRateLimit, ApiKeys } from "./api-keys/types.ts";
import { createAuditLog } from "./audit/audit-log.ts";
import type { RedactRule } from "./audit/json.ts";
import type { AuditLog } from "./audit/types.ts";
import { createBursts } from "./bursts/bursts.ts";
import type { Bursts } from "./bursts/types.ts";
import { createCounters } from "./counters/counters.ts";
import type { Counters } from "./counters/types.ts";
import { createIdempotency } from "./idempotency/idempotency.ts";
import type { Idempotency } from "./idempotency/types.ts";
import type { Clock } from "./internal/clock.ts";
import {
  checkPreviousSecrets,
  checkSecretSource,
  type PreviousSecretsSource,
  type SecretSource,
} from "./internal/crypto.ts";
import type { GroundworkDatabase } from "./internal/db.ts";
import type { Duration } from "./internal/duration.ts";
import { GroundworkError } from "./internal/errors.ts";
import type { Logger } from "./internal/logger.ts";
import { hasTableColumns } from "./internal/table.ts";
import { createTelemetry, type OpenTelemetryApi } from "./internal/telemetry.ts";
import { createJobs } from "./jobs/jobs.ts";
import type { Jobs } from "./jobs/types.ts";
import { createLocks } from "./locks/locks.ts";
import type { Locks } from "./locks/types.ts";
import { createRateLimiter } from "./rate-limit/limiter.ts";
import type { OnError, RateLimiter, RateLimitStore } from "./rate-limit/types.ts";
import type { ApiKeysTable } from "./schema/api-keys.ts";
import type { AuditLogTable } from "./schema/audit-log.ts";
import { BURST_COLUMNS, type BurstsTable } from "./schema/bursts.ts";
import { COUNTER_COLUMNS, type CountersTable } from "./schema/counters.ts";
import type { IdempotencyKeysTable } from "./schema/idempotency-keys.ts";
import type { JobSchedulesTable, JobsTable } from "./schema/jobs.ts";
import { LOCK_COLUMNS, type LocksTable } from "./schema/locks.ts";
import type { RateLimitsTable } from "./schema/rate-limits.ts";
import { SETTINGS_COLUMNS, type SettingsTable } from "./schema/settings.ts";
import { TOKEN_COLUMNS, type TokensTable } from "./schema/tokens.ts";
import { settingsAuditEvent } from "./settings/audit.ts";
import { createSettings } from "./settings/settings.ts";
import type { Settings, SettingsChange } from "./settings/types.ts";
import { createTokens } from "./tokens/tokens.ts";
import type { Tokens } from "./tokens/types.ts";
import type { Webhooks, WebhooksOptions } from "./webhooks/types.ts";
import { createWebhooks } from "./webhooks/webhooks.ts";

export type { Clock } from "./internal/clock.ts";
export type { PreviousSecretsSource, Secret, SecretSource } from "./internal/crypto.ts";
export type { GroundworkDatabase } from "./internal/db.ts";
export type { Duration, DurationUnit } from "./internal/duration.ts";
export { GroundworkError, type GroundworkErrorCode, isGroundworkError } from "./internal/errors.ts";
export {
  type ContextFirstLogger,
  type LogContext,
  type Logger,
  pinoLogger,
} from "./internal/logger.ts";
export type { OpenTelemetryApi } from "./internal/telemetry.ts";

export interface GroundworkOptions<
  TAuditAction extends string = never,
  TAuditEntity extends string = string,
  TScopes extends Record<string, string> = Record<never, string>,
> {
  /**
   * Your Drizzle Postgres database, from any driver. groundwork only calls `execute()`, so a
   * database opened asynchronously works as `{ execute: async (q) => (await getDb()).execute(q) }`.
   */
  readonly db: GroundworkDatabase;
  /**
   * Your groundwork tables, usually `import * as tables from "./db/schema/groundwork"`.
   * Modules whose table is missing throw when you first use them.
   */
  readonly tables: {
    readonly rateLimits?: RateLimitsTable | undefined;
    readonly auditLog?: AuditLogTable | undefined;
    readonly apiKeys?: ApiKeysTable | undefined;
    readonly jobs?: JobsTable | undefined;
    readonly jobSchedules?: JobSchedulesTable | undefined;
    readonly idempotencyKeys?: IdempotencyKeysTable | undefined;
    /*
     * Added in 1.2 with names an app's schema may already use for its own exports. Anything is
     * accepted under them, and only groundwork's own table is used: see `addedTable`.
     */
    readonly counters?: CountersTable | object | undefined;
    readonly settings?: SettingsTable | object | undefined;
    readonly bursts?: BurstsTable | object | undefined;
    /** Added in 1.5, the same way. */
    readonly locks?: LocksTable | object | undefined;
    /** Added in 1.6, the same way. */
    readonly tokens?: TokensTable | object | undefined;
  };
  /**
   * At least 32 bytes. Changing it invalidates every API key and resets every rate limit. Reusing
   * a secret the app already has (such as `BETTER_AUTH_SECRET`) is safe: groundwork only uses keys
   * derived from it with HKDF, never the secret itself.
   *
   * Pass a function to read it on first use instead, for example when the environment isn't set
   * during `next build`, or in a worker that only runs jobs: `secret: () => env.GROUNDWORK_SECRET`.
   */
  readonly secret: SecretSource;
  /**
   * Secrets used before `secret`, newest first, or a function that returns them on first use.
   * API keys stored under one of them still verify, and move to `secret` when they're next used;
   * idempotency keys stored under one are still replayed until they expire. Rate limits start
   * over. See "Rotating the secret" in the core-concepts docs.
   */
  readonly previousSecrets?: PreviousSecretsSource | undefined;
  /** Defaults to `console` (warnings and errors only). */
  readonly logger?: Logger | undefined;
  /** Defaults to each store's own clock. Inject one in tests. */
  readonly clock?: Clock | undefined;
  /**
   * Your `@opentelemetry/api` (`import * as otel from "@opentelemetry/api"`). Jobs, rate limits,
   * API keys, idempotency, locks and tokens then record spans, and a job's run continues the trace
   * of the request that enqueued it. Defaults to no tracing.
   */
  readonly opentelemetry?: OpenTelemetryApi | undefined;
  readonly rateLimit?:
    | {
        /** Defaults to `"memory"`. */
        readonly onError?: OnError | undefined;
        /** Defaults to `"1s"`. */
        readonly timeout?: Duration | false | undefined;
        readonly memory?: { readonly maxKeys?: number | undefined } | undefined;
        /** After the store fails, skip it for this long before trying again. Defaults to `"5s"`. */
        readonly outageRetry?: Duration | undefined;
        /** Another store, such as `redisStore()`, instead of the Postgres table. */
        readonly store?: RateLimitStore | undefined;
      }
    | undefined;
  readonly audit?:
    | {
        /** Every action your app records. `gw.audit` is typed from this list, plus `api_key.*`. */
        readonly actions: readonly TAuditAction[];
        /** Entity types. When given, `entity.type` is typed and checked too (plus `"api_key"`). */
        readonly entityTypes?: readonly TAuditEntity[] | undefined;
        /** Keys to redact in `changes` and `metadata`, on top of `DEFAULT_REDACT`. */
        readonly redact?: readonly RedactRule[] | undefined;
        /** `false` to use only your own `redact` rules. */
        readonly redactDefaults?: boolean | undefined;
      }
    | undefined;
  readonly apiKeys?:
    | {
        /** The start of every key, such as `"vnt"` for `vnt_…`. */
        readonly namespace: string;
        /** Every scope your API knows, with a description. `gw.apiKeys` is typed from it. */
        readonly scopes: TScopes;
        /** Append a CRC32 checksum to new keys. Defaults to `true`. */
        readonly checksum?: boolean | undefined;
        /** The limit new keys get by default: 60 per minute. `null` for none. Uses `gw.rateLimit`. */
        readonly defaultRateLimit?: ApiKeyRateLimit | null | undefined;
        /** The hash an older system stored for a key, so its keys keep working. See the API-key docs. */
        readonly legacyHash?: ((key: string) => string) | undefined;
        /** Called after every change to a key, after the audit entry is written. */
        readonly onEvent?:
          | ((event: ApiKeyEvent<keyof TScopes & string>) => void | Promise<void>)
          | undefined;
        /** Receives background writes, such as Next.js `after` or `ctx.waitUntil`. */
        readonly waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
      }
    | undefined;
  readonly jobs?:
    | {
        /** How long a claimed job is reserved; workers renew it while the job runs. Defaults to `"1m"`. */
        readonly lease?: Duration | undefined;
        /**
         * Identifies this worker in `locked_by`. Defaults to `<hostname>:<pid>:<random>`.
         * Each running process needs its own: two that share one can finish each other's jobs.
         */
        readonly workerId?: string | undefined;
        /**
         * Wakes idle workers as soon as a job is enqueued, with Postgres `LISTEN`/`NOTIFY`,
         * instead of at their next poll; see `JobsOptions.notify`. Defaults to `false`.
         */
        readonly notify?: boolean | undefined;
        /**
         * Schedules `gw.rateLimit.cleanup()` every hour when rate limiting is set up. Defaults to
         * `true`.
         */
        readonly rateLimitCleanup?: boolean | undefined;
        /**
         * Schedules `gw.idempotency.cleanup()` every hour when the idempotency table is set up.
         * Defaults to `true`.
         */
        readonly idempotencyCleanup?: boolean | undefined;
        /**
         * Schedules `gw.counters.prune()` every hour when the counters table is set up. Defaults
         * to `true`.
         */
        readonly countersPrune?: boolean | undefined;
        /**
         * Schedules `gw.bursts.cleanup()` every hour when the bursts table is set up. Defaults to
         * `true`.
         */
        readonly burstsCleanup?: boolean | undefined;
        /**
         * Schedules `gw.locks.cleanup()` every hour when the locks table is set up. Defaults to
         * `true`.
         */
        readonly locksCleanup?: boolean | undefined;
        /**
         * Schedules `gw.tokens.cleanup()` every hour when the tokens table is set up. Defaults to
         * `true`.
         */
        readonly tokensCleanup?: boolean | undefined;
      }
    | undefined;
  /**
   * Signed outbound webhooks, delivered by the jobs module's workers. Configuring them defines
   * the `groundwork.webhook` job type on every instance, so any worker can deliver.
   */
  readonly webhooks?: Omit<WebhooksOptions, "jobs" | "clock" | "logger"> | undefined;
  readonly settings?:
    | {
        /**
         * Called after every settings change, after it's recorded in the audit log: to tell other
         * processes to drop their cached copy, say.
         */
        readonly onChange?: ((change: SettingsChange) => void | Promise<void>) | undefined;
      }
    | undefined;
  readonly idempotency?:
    | {
        /** How long a completed response is replayed. Defaults to `"24h"`. */
        readonly ttl?: Duration | undefined;
        /** How soon a crashed request frees its key; renewed while the request runs. Defaults to `"30s"`. */
        readonly lease?: Duration | undefined;
      }
    | undefined;
}

/**
 * The instance `createGroundwork()` returns. Its type parameters come from the options: audit
 * actions, audit entity types and API-key scopes. A bare `Groundwork` accepts any instance.
 */
export interface Groundwork<
  TAuditAction extends string = string,
  TAuditEntity extends string = string,
  TScope extends string = string,
> {
  readonly rateLimit: RateLimiter;
  /** Also accepts groundwork's own `api_key.*` actions, which API-key changes record. */
  readonly audit: AuditLog<TAuditAction | ApiKeyAuditAction, TAuditEntity | "api_key">;
  readonly apiKeys: ApiKeys<TScope>;
  readonly jobs: Jobs;
  readonly idempotency: Idempotency;
  /** Counters per subject in time buckets, with series and leaderboards. */
  readonly counters: Counters;
  /**
   * Settings per scope over defaults, changed by merging patches. Changes are recorded in the
   * audit log when `audit.actions` includes `"settings.update"`.
   */
  readonly settings: Settings;
  /** Burst detection, such as raids: trips when enough members hit a scope within a window. */
  readonly bursts: Bursts;
  /**
   * Distributed locks: one holder per name across every process, with a lease that frees the
   * lock when its holder crashes.
   */
  readonly locks: Locks;
  /**
   * One-time tokens for links (password resets, invites, magic links) and short codes to type,
   * stored as HMACs and used at most as often as allowed.
   */
  readonly tokens: Tokens;
  /** Signed outbound webhooks, queued as jobs and retried with backoff. Needs `webhooks` options. */
  readonly webhooks: Webhooks;
}

/** Wires every module to one database, one secret, one logger and one clock. */
export function createGroundwork<
  const TAuditAction extends string = never,
  const TAuditEntity extends string = string,
  const TScopes extends Record<string, string> = Record<never, string>,
>(
  options: GroundworkOptions<TAuditAction, TAuditEntity, TScopes>,
): Groundwork<TAuditAction, TAuditEntity, keyof TScopes & string> {
  type TScope = keyof TScopes & string;
  if (typeof options !== "object" || options === null) {
    throw new GroundworkError("invalid_config", "createGroundwork needs an options object.");
  }
  const { db, tables, secret, previousSecrets, logger, clock, opentelemetry } = options;
  if (!db || typeof db.execute !== "function") {
    throw new GroundworkError("invalid_config", "db must be a Drizzle Postgres database.");
  }
  if (typeof tables !== "object" || tables === null) {
    throw new GroundworkError(
      "invalid_config",
      'tables is required: import * as tables from "./your/groundwork/schema".',
    );
  }
  // A plain secret fails at startup, not on the first request; a function fails on first use.
  checkSecretSource(secret);
  checkPreviousSecrets(previousSecrets);
  // Something other than the API module fails at startup.
  createTelemetry(opentelemetry);

  const traces = opentelemetry === undefined ? {} : { opentelemetry };
  const shared = {
    secret,
    ...(logger === undefined ? {} : { logger }),
    ...(clock === undefined ? {} : { clock }),
    ...traces,
  };
  // Only the modules whose stored hashes are worth keeping across a change of secret take these.
  const previous = previousSecrets === undefined ? {} : { previousSecrets };
  const missingTable = (module: string, table: string) =>
    new GroundworkError(
      "invalid_config",
      `gw.${module} needs the ${table} table: export it from your groundwork schema file (const { ${table} } = groundworkTables()) and pass it in tables.`,
    );

  /**
   * A table added in 1.2 or later. An app's `import * as tables` may export something of its own under the
   * same name, which must not break anything until the module is used.
   */
  function addedTable<T>(
    value: unknown,
    columns: readonly string[],
    module: string,
    key: string,
  ): T {
    if (value === undefined) throw missingTable(module, key);
    if (!hasTableColumns(value, columns)) {
      const alias = `gw${key[0]?.toUpperCase()}${key.slice(1)}`;
      throw new GroundworkError(
        "invalid_config",
        `tables.${key} isn't groundwork's ${key} table. If your schema exports a ${key} of its own, export groundwork's under another name (const { ${key}: ${alias} } = groundworkTables()) and pass tables: { ...tables, ${key}: ${alias} }.`,
      );
    }
    return value as T;
  }

  let rateLimit: RateLimiter | undefined;
  function getRateLimit(): RateLimiter {
    if (rateLimit) return rateLimit;
    const config = options.rateLimit ?? {};
    const common = {
      ...shared,
      ...(config.onError === undefined ? {} : { onError: config.onError }),
      ...(config.timeout === undefined ? {} : { timeout: config.timeout }),
      ...(config.memory === undefined ? {} : { memory: config.memory }),
      ...(config.outageRetry === undefined ? {} : { outageRetry: config.outageRetry }),
    };
    if (config.store !== undefined) {
      rateLimit = createRateLimiter({ ...common, store: config.store });
    } else {
      if (tables.rateLimits === undefined) throw missingTable("rateLimit", "rateLimits");
      rateLimit = createRateLimiter({ ...common, db, table: tables.rateLimits });
    }
    return rateLimit;
  }

  type Audit = AuditLog<TAuditAction | ApiKeyAuditAction, TAuditEntity | "api_key">;
  let audit: Audit | undefined;
  function getAudit(): Audit {
    if (audit) return audit;
    const config = options.audit;
    if (config === undefined) {
      throw new GroundworkError(
        "invalid_config",
        'gw.audit needs its actions: createGroundwork({ audit: { actions: ["post.create", …] } }).',
      );
    }
    if (tables.auditLog === undefined) throw missingTable("audit", "auditLog");
    audit = createAuditLog<TAuditAction | ApiKeyAuditAction, TAuditEntity | "api_key">({
      db,
      table: tables.auditLog,
      actions: [...new Set([...config.actions, ...API_KEY_AUDIT_ACTIONS])],
      entityTypes:
        config.entityTypes === undefined
          ? undefined
          : [...new Set([...config.entityTypes, "api_key" as const])],
      redact: config.redact,
      redactDefaults: config.redactDefaults,
      clock,
    });
    return audit;
  }

  let apiKeys: ApiKeys<TScope> | undefined;
  function getApiKeys(): ApiKeys<TScope> {
    if (apiKeys) return apiKeys;
    const config = options.apiKeys;
    if (config === undefined) {
      throw new GroundworkError(
        "invalid_config",
        'gw.apiKeys needs its namespace and scopes: createGroundwork({ apiKeys: { namespace: "vnt", scopes: { … } } }).',
      );
    }
    if (tables.apiKeys === undefined) throw missingTable("apiKeys", "apiKeys");
    const canRateLimit = options.rateLimit?.store !== undefined || tables.rateLimits !== undefined;
    if (!canRateLimit && config.defaultRateLimit !== null) {
      throw new GroundworkError(
        "invalid_config",
        "API keys get a 60-per-minute limit by default, which needs gw.rateLimit: export the rateLimits table too, or set apiKeys.defaultRateLimit: null.",
      );
    }
    // With the audit log configured, every change to a key is recorded: in the caller's
    // transaction when they pass `tx`, otherwise right after the change (see docs/api-keys.md).
    const auditLog =
      options.audit !== undefined && tables.auditLog !== undefined ? getAudit() : undefined;
    apiKeys = createApiKeys<TScopes>({
      ...shared,
      ...previous,
      db,
      table: tables.apiKeys,
      namespace: config.namespace,
      scopes: config.scopes,
      checksum: config.checksum,
      rateLimiter: canRateLimit ? getRateLimit() : undefined,
      defaultRateLimit: config.defaultRateLimit,
      legacyHash: config.legacyHash,
      waitUntil: config.waitUntil,
      onEvent: async (event) => {
        if (auditLog) await auditLog.record(apiKeyAuditEvent(event), { tx: event.tx });
        if (config.onEvent) await config.onEvent(event);
      },
    });
    return apiKeys;
  }

  let jobs: Jobs | undefined;
  function getJobs(): Jobs {
    if (jobs) return jobs;
    if (tables.jobs === undefined) throw missingTable("jobs", "jobs");
    if (tables.jobSchedules === undefined) throw missingTable("jobs", "jobSchedules");
    const config = options.jobs ?? {};
    // Cached only once the cleanup schedules are on it, so a config error here can't leave a
    // cached instance without them.
    const created = createJobs({
      db,
      table: tables.jobs,
      schedulesTable: tables.jobSchedules,
      lease: config.lease,
      workerId: config.workerId,
      notify: config.notify,
      clock,
      logger,
      ...traces,
    });
    const canRateLimit = options.rateLimit?.store !== undefined || tables.rateLimits !== undefined;
    if (config.rateLimitCleanup !== false && canRateLimit) {
      const limiter = getRateLimit();
      created.schedule("groundwork.rate-limit-cleanup", { every: "1h" }, async () => ({
        deleted: await limiter.cleanup(),
      }));
    }
    if (config.idempotencyCleanup !== false && tables.idempotencyKeys !== undefined) {
      const keys = getIdempotency();
      created.schedule("groundwork.idempotency-cleanup", { every: "1h" }, async () => ({
        deleted: await keys.cleanup(),
      }));
    }
    if (config.countersPrune !== false && hasTableColumns(tables.counters, COUNTER_COLUMNS)) {
      const kept = getCounters();
      created.schedule("groundwork.counters-prune", { every: "1h" }, async () => ({
        deleted: await kept.prune(),
      }));
    }
    if (config.burstsCleanup !== false && hasTableColumns(tables.bursts, BURST_COLUMNS)) {
      const detectors = getBursts();
      created.schedule("groundwork.bursts-cleanup", { every: "1h" }, async () => ({
        deleted: await detectors.cleanup(),
      }));
    }
    if (config.locksCleanup !== false && hasTableColumns(tables.locks, LOCK_COLUMNS)) {
      const held = getLocks();
      created.schedule("groundwork.locks-cleanup", { every: "1h" }, async () => ({
        deleted: await held.cleanup(),
      }));
    }
    if (config.tokensCleanup !== false && hasTableColumns(tables.tokens, TOKEN_COLUMNS)) {
      const issued = getTokens();
      created.schedule("groundwork.tokens-cleanup", { every: "1h" }, async () => ({
        deleted: await issued.cleanup(),
      }));
    }
    if (options.webhooks !== undefined) {
      webhooks = createWebhooks({ ...options.webhooks, jobs: created, clock, logger });
    }
    jobs = created;
    return created;
  }

  let webhooks: Webhooks | undefined;
  function getWebhooks(): Webhooks {
    if (webhooks) return webhooks;
    if (options.webhooks === undefined) {
      throw new GroundworkError(
        "invalid_config",
        "gw.webhooks needs resolve: createGroundwork({ webhooks: { resolve: (endpointId) => ({ url, secret }) } }).",
      );
    }
    // Creating the jobs creates the webhooks with them.
    getJobs();
    return webhooks as unknown as Webhooks;
  }

  let bursts: Bursts | undefined;
  function getBursts(): Bursts {
    if (bursts) return bursts;
    const table = addedTable<BurstsTable>(tables.bursts, BURST_COLUMNS, "bursts", "bursts");
    bursts = createBursts({ db, table, clock });
    return bursts;
  }

  let locks: Locks | undefined;
  function getLocks(): Locks {
    if (locks) return locks;
    const table = addedTable<LocksTable>(tables.locks, LOCK_COLUMNS, "locks", "locks");
    locks = createLocks({ db, table, clock, logger, ...traces });
    return locks;
  }

  let tokens: Tokens | undefined;
  function getTokens(): Tokens {
    if (tokens) return tokens;
    const table = addedTable<TokensTable>(tables.tokens, TOKEN_COLUMNS, "tokens", "tokens");
    tokens = createTokens({ ...shared, ...previous, db, table });
    return tokens;
  }

  let settings: Settings | undefined;
  function getSettings(): Settings {
    if (settings) return settings;
    const table = addedTable<SettingsTable>(
      tables.settings,
      SETTINGS_COLUMNS,
      "settings",
      "settings",
    );
    // Changes are recorded in the audit log when the app declared "settings.update" among its
    // actions (and "settings.reset" to record resets as such), in the change's transaction when
    // it had one. Opt-in, so gw.audit's types stay exactly the app's.
    const declared = new Set<string>(options.audit?.actions ?? []);
    // getAudit() throws if the auditLog table is missing: declaring the action is asking for it.
    const auditLog = declared.has("settings.update") ? getAudit() : undefined;
    const entityTypes = options.audit?.entityTypes as readonly string[] | undefined;
    if (auditLog && entityTypes !== undefined && !entityTypes.includes("settings")) {
      throw new GroundworkError(
        "invalid_config",
        'Recording settings changes needs "settings" in audit.entityTypes, next to "settings.update" in audit.actions.',
      );
    }
    const userOnChange = options.settings?.onChange;
    settings = createSettings({
      db,
      table,
      clock,
      onChange: async (change) => {
        if (auditLog) {
          const event = settingsAuditEvent(change);
          const action =
            event.action === "settings.reset" && !declared.has("settings.reset")
              ? "settings.update"
              : event.action;
          await auditLog.record({ ...event, action } as never, { tx: change.tx });
        }
        if (userOnChange) await userOnChange(change);
      },
    });
    return settings;
  }

  let counters: Counters | undefined;
  function getCounters(): Counters {
    if (counters) return counters;
    const table = addedTable<CountersTable>(
      tables.counters,
      COUNTER_COLUMNS,
      "counters",
      "counters",
    );
    counters = createCounters({ db, table, clock });
    return counters;
  }

  let idempotency: Idempotency | undefined;
  function getIdempotency(): Idempotency {
    if (idempotency) return idempotency;
    if (tables.idempotencyKeys === undefined) throw missingTable("idempotency", "idempotencyKeys");
    const config = options.idempotency ?? {};
    idempotency = createIdempotency({
      ...shared,
      ...previous,
      db,
      table: tables.idempotencyKeys,
      ttl: config.ttl,
      lease: config.lease,
    });
    return idempotency;
  }

  return {
    get rateLimit() {
      return getRateLimit();
    },
    get audit() {
      return getAudit();
    },
    get apiKeys() {
      return getApiKeys();
    },
    get jobs() {
      return getJobs();
    },
    get idempotency() {
      return getIdempotency();
    },
    get counters() {
      return getCounters();
    },
    get settings() {
      return getSettings();
    },
    get bursts() {
      return getBursts();
    },
    get locks() {
      return getLocks();
    },
    get tokens() {
      return getTokens();
    },
    get webhooks() {
      return getWebhooks();
    },
  };
}
