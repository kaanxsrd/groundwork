import { randomBase64Url } from "../internal/crypto.ts";
import { parseDuration } from "../internal/duration.ts";
import { GroundworkError, isGroundworkError } from "../internal/errors.ts";
import { storableId } from "../internal/text.ts";
import type { JobContext, JobFailure } from "../jobs/types.ts";
import { secretKey, signWebhook } from "./signing.ts";
import type {
  WebhookDelivery,
  WebhookEndpoint,
  WebhookFailureReason,
  WebhookMessage,
  WebhookSendOptions,
  WebhookSent,
  Webhooks,
  WebhooksOptions,
} from "./types.ts";

const JOB_TYPE = "groundwork.webhook";
const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const TYPE = /^[A-Za-z0-9_.:/-]{1,200}$/;
const DEFAULT_DELAYS = ["5s", "5m", "30m", "2h", "5h", "10h", "10h"] as const;
const MAX_TIMEOUT_MS = 5 * 60_000;
/** Headers groundwork sets, which an endpoint's own headers can't replace. */
const RESERVED = new Set(["webhook-id", "webhook-timestamp", "webhook-signature", "content-type"]);

interface Payload {
  readonly endpoint: string;
  readonly id: string;
  readonly type: string;
  readonly timestamp: string;
  readonly data: unknown;
}

function validEndpointId(value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > 200) {
    throw new GroundworkError(
      "invalid_argument",
      "endpointId must be a non-empty string of at most 200 characters.",
    );
  }
  return storableId(value, "endpointId");
}

/** A failure the next attempt can't fix: the message is given up on without retrying. */
class GiveUp {
  constructor(
    readonly reason: WebhookFailureReason,
    readonly message: string,
    readonly status?: number,
  ) {}
}

/** Why fetch failed, without the URL, which can hold a token. */
function describe(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return `No answer within ${timeoutMs / 1000}s.`;
  }
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  const code = cause?.code ?? (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error ? error.name : "Error";
  return `The request failed (${typeof code === "string" ? code : name}).`;
}

/**
 * Signed outbound webhooks, the Standard Webhooks way: queued as jobs (in your transaction if
 * you like), signed with the endpoint's secret, retried with backoff for about a day.
 *
 * ```ts
 * const webhooks = createWebhooks({ jobs, resolve: (id) => endpoints.find(id) });
 * await webhooks.send(endpoint.id, { type: "order.paid", data: { orderId } }, { tx });
 * ```
 */
export function createWebhooks(options: WebhooksOptions): Webhooks {
  if (typeof options !== "object" || options === null) {
    throw new GroundworkError("invalid_config", "createWebhooks needs { jobs, resolve }.");
  }
  const { jobs, resolve, checkUrl, onFailure, clock, logger } = options;
  if (!jobs || typeof jobs.define !== "function") {
    throw new GroundworkError("invalid_config", "webhooks need jobs: createWebhooks({ jobs, … }).");
  }
  if (typeof resolve !== "function") {
    throw new GroundworkError(
      "invalid_config",
      "webhooks need resolve(endpointId), returning { url, secret } from your endpoints table.",
    );
  }
  let timeoutMs: number;
  try {
    timeoutMs = parseDuration(options.timeout ?? "15s", { label: "webhook timeout", minMs: 1 });
  } catch (error) {
    if (!isGroundworkError(error)) throw error;
    throw new GroundworkError("invalid_config", error.message);
  }
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new GroundworkError("invalid_config", "The webhook timeout can be at most 5m.");
  }
  if (options.fetch !== undefined && typeof options.fetch !== "function") {
    throw new GroundworkError("invalid_config", "webhooks.fetch must be a function.");
  }
  // The global one is looked up on each call, so a fetch patched later (by tracing, say) is used.
  const send: (url: URL, init: RequestInit) => Promise<Response> =
    options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const userAgent = options.userAgent ?? "groundwork-webhooks";
  const now = () => clock?.now() ?? new Date();

  async function giveUp(
    payload: Payload,
    attempt: number,
    reason: WebhookFailureReason,
    message: string,
  ) {
    logger?.warn(
      `Webhook ${payload.id} to endpoint ${payload.endpoint} was given up on: ${message}`,
      {
        reason,
        type: payload.type,
      },
    );
    if (!onFailure) return;
    try {
      await onFailure({
        endpointId: payload.endpoint,
        id: payload.id,
        type: payload.type,
        reason,
        message,
        attempt,
      });
    } catch (error) {
      logger?.error("webhooks onFailure threw.", {
        id: payload.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The endpoint, checked, or a reason to give up. */
  async function endpointFor(payload: Payload): Promise<{ url: URL; endpoint: WebhookEndpoint }> {
    const endpoint = await resolve(payload.endpoint);
    if (endpoint === null || endpoint === undefined) {
      throw new GiveUp("no_endpoint", "The endpoint no longer exists.");
    }
    let url: URL;
    try {
      url = new URL(endpoint.url);
    } catch {
      throw new GiveUp("invalid_endpoint", "The endpoint's URL isn't a URL.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new GiveUp("invalid_endpoint", "The endpoint's URL must be http: or https:.");
    }
    if (checkUrl && !(await checkUrl(url))) {
      throw new GiveUp("invalid_endpoint", "checkUrl refused the endpoint's URL.");
    }
    try {
      for (const secret of typeof endpoint.secret === "string"
        ? [endpoint.secret]
        : endpoint.secret) {
        secretKey(secret);
      }
    } catch (error) {
      throw new GiveUp("invalid_endpoint", error instanceof Error ? error.message : String(error));
    }
    return { url, endpoint };
  }

  async function deliver(payload: Payload, context: JobContext): Promise<WebhookDelivery> {
    let target: { url: URL; endpoint: WebhookEndpoint };
    try {
      target = await endpointFor(payload);
    } catch (error) {
      if (!(error instanceof GiveUp)) throw error;
      await giveUp(payload, context.attempt, error.reason, error.message);
      return { delivered: false, reason: error.reason };
    }
    const body = JSON.stringify({
      type: payload.type,
      timestamp: payload.timestamp,
      data: payload.data,
    });
    // Each attempt is signed with its own time, as receivers reject old timestamps.
    const timestamp = Math.floor(now().getTime() / 1000);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(target.endpoint.headers ?? {})) {
      if (!RESERVED.has(name.toLowerCase())) headers[name] = value;
    }
    Object.assign(headers, {
      "content-type": "application/json",
      "user-agent": userAgent,
      "webhook-id": payload.id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signWebhook({
        id: payload.id,
        timestamp,
        body,
        secret: target.endpoint.secret,
      }),
    });
    let response: Response;
    try {
      response = await send(target.url, {
        method: "POST",
        headers,
        body,
        // A redirect could lead anywhere, including your own network: it counts as a failure.
        redirect: "manual",
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (error) {
      throw new Error(describe(error, timeoutMs));
    }
    // The body isn't needed; cancelling it frees the connection.
    await response.body?.cancel().catch(() => {});
    if (response.status >= 200 && response.status < 300) {
      return { delivered: true, status: response.status };
    }
    if (response.status === 410) {
      await giveUp(payload, context.attempt, "gone", "The endpoint answered 410 Gone.");
      return { delivered: false, status: 410, reason: "gone" };
    }
    throw new Error(`The endpoint answered ${response.status}.`);
  }

  const job = jobs.define(JOB_TYPE, {
    maxAttempts: options.maxAttempts ?? DEFAULT_DELAYS.length + 1,
    backoff: options.backoff ?? { delays: DEFAULT_DELAYS },
    run: (payload: Payload, context: JobContext) => deliver(payload, context),
    onExhausted: (payload: Payload, failure: JobFailure) =>
      giveUp(payload, failure.attempt, "attempts", failure.message),
  });

  function messageOf(message: WebhookMessage) {
    if (typeof message !== "object" || message === null) {
      throw new GroundworkError("invalid_argument", "A webhook message is { type, data }.");
    }
    if (typeof message.type !== "string" || !TYPE.test(message.type)) {
      throw new GroundworkError(
        "invalid_argument",
        'A webhook type is 1 to 200 letters, digits or _ . : / - (for example "order.paid").',
      );
    }
    const id = message.id ?? `msg_${randomBase64Url(18).replace(/-/g, "_")}`;
    if (typeof id !== "string" || !ID.test(id)) {
      throw new GroundworkError(
        "invalid_argument",
        "A webhook id is 1 to 200 letters, digits or _ . : -.",
      );
    }
    return { id, type: message.type, timestamp: now().toISOString(), data: message.data ?? null };
  }

  return {
    jobType: JOB_TYPE,

    async send(endpointId, message, sendOptions: WebhookSendOptions = {}): Promise<WebhookSent> {
      const endpoint = validEndpointId(endpointId);
      const base = messageOf(message);
      const result = await job.enqueue(
        { endpoint, ...base },
        {
          tx: sendOptions.tx,
          delay: sendOptions.delay,
          dedupeKey: `${endpoint}\u001f${base.id}`,
        },
      );
      return { id: base.id, endpointId: endpoint, jobId: result.id, created: result.created };
    },

    async sendMany(endpointIds, message, sendOptions: WebhookSendOptions = {}) {
      if (!Array.isArray(endpointIds) || endpointIds.length > 1_000) {
        throw new GroundworkError("invalid_argument", "sendMany takes up to 1000 endpoint ids.");
      }
      if (endpointIds.length === 0) return [];
      const endpoints = endpointIds.map(validEndpointId);
      const base = messageOf(message);
      const results = await job.enqueueMany(
        endpoints.map((endpoint) => ({
          payload: { endpoint, ...base },
          delay: sendOptions.delay,
          dedupeKey: `${endpoint}\u001f${base.id}`,
        })),
        { tx: sendOptions.tx },
      );
      return results.map((result, index) => ({
        id: base.id,
        endpointId: endpoints[index] as string,
        jobId: result.id,
        created: result.created,
      }));
    },
  };
}
