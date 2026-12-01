import type { Clock } from "../internal/clock.ts";
import type { GroundworkDatabase } from "../internal/db.ts";
import type { Duration } from "../internal/duration.ts";
import type { Logger } from "../internal/logger.ts";
import type { BackoffOptions, Jobs } from "../jobs/types.ts";

/** Where to deliver, from your own table. */
export interface WebhookEndpoint {
  /** An `https:` URL (`http:` works too, for development). */
  readonly url: string;
  /**
   * The endpoint's `whsec_…` secret (from `generateWebhookSecret()`), or several while rotating
   * it: the message is signed with each, and receivers accept any of them.
   */
  readonly secret: string | readonly string[];
  /** Extra headers, such as the receiver's own auth. They can't replace the `webhook-*` ones. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

/** Why a message was given up on. */
export type WebhookFailureReason =
  /** `resolve` returned nothing: the endpoint was deleted. */
  | "no_endpoint"
  /** The endpoint's URL or secret is invalid, or `checkUrl` refused the URL. */
  | "invalid_endpoint"
  /** The endpoint answered 410 Gone: it wants no more messages. */
  | "gone"
  /** Every attempt failed. */
  | "attempts";

export interface WebhookFailure {
  readonly endpointId: string;
  /** The message's id, its `webhook-id`. */
  readonly id: string;
  readonly type: string;
  readonly reason: WebhookFailureReason;
  readonly message: string;
  readonly attempt: number;
}

export interface WebhooksOptions {
  /** Delivery runs as jobs of type `groundwork.webhook` on these jobs' workers. */
  readonly jobs: Jobs;
  /**
   * Looks up an endpoint by your id at delivery time, so a changed URL or secret applies to
   * messages already queued and a deleted endpoint gets none. Return `null` for one that's gone.
   */
  readonly resolve: (
    endpointId: string,
  ) => WebhookEndpoint | null | undefined | Promise<WebhookEndpoint | null | undefined>;
  /** How long one attempt may take. Defaults to `"15s"`; at most `"5m"`. */
  readonly timeout?: Duration | undefined;
  /** Attempts per message. Defaults to 8. */
  readonly maxAttempts?: number | undefined;
  /**
   * Waits between attempts. Defaults to `5s`, `5m`, `30m`, `2h`, `5h`, `10h`, `10h`: a message
   * is retried for about a day.
   */
  readonly backoff?: BackoffOptions | undefined;
  /**
   * Called with each endpoint URL before it's used; return `false` to refuse it. Only `http:` and
   * `https:` pass in any case. For rules on the URL itself: a DNS check here can't stop DNS
   * rebinding, since `fetch` looks the host up again (see docs/webhooks.md).
   */
  readonly checkUrl?: ((url: URL) => boolean | Promise<boolean>) | undefined;
  /**
   * Called when a message is given up on: to tell its owner, or to disable the endpoint. Once,
   * except that a worker stopping at that very moment can make it run again.
   */
  readonly onFailure?: ((failure: WebhookFailure) => void | Promise<void>) | undefined;
  /** Defaults to `"groundwork-webhooks"`. */
  readonly userAgent?: string | undefined;
  /** Defaults to the global `fetch`. */
  readonly fetch?: ((url: URL, init: RequestInit) => Promise<Response>) | undefined;
  readonly clock?: Clock | undefined;
  readonly logger?: Logger | undefined;
}

export interface WebhookMessage {
  /** The event, such as `"order.paid"`. */
  readonly type: string;
  /** Any JSON value. It's stored in the job until delivered, so leave secrets out. */
  readonly data: unknown;
  /**
   * Your own id for the message, its `webhook-id`, such as the event's id: sending it again to
   * the same endpoint while it's still queued does nothing. Defaults to a random `msg_…` id.
   */
  readonly id?: string | undefined;
}

export interface WebhookSendOptions {
  /** Queue it in this transaction: it's only sent if the transaction commits. */
  readonly tx?: GroundworkDatabase | undefined;
  /** Not before this long from now. */
  readonly delay?: Duration | undefined;
}

export interface WebhookSent {
  /** The message's id, its `webhook-id`. */
  readonly id: string;
  readonly endpointId: string;
  /** The delivery job: `jobs.get(jobId)` shows its attempts and result. */
  readonly jobId: string;
  /** `false` when a message with this id was already queued for the endpoint. */
  readonly created: boolean;
}

export interface Webhooks {
  /** The job type deliveries run as. */
  readonly jobType: "groundwork.webhook";
  /** Queues `message` for one endpoint. */
  send(
    endpointId: string,
    message: WebhookMessage,
    options?: WebhookSendOptions,
  ): Promise<WebhookSent>;
  /** Queues `message` for each endpoint, up to 1,000, with one id. */
  sendMany(
    endpointIds: readonly string[],
    message: WebhookMessage,
    options?: WebhookSendOptions,
  ): Promise<WebhookSent[]>;
}

/** What a delivery job returns, in `jobs.get(jobId).result`. */
export interface WebhookDelivery {
  readonly delivered: boolean;
  /** The endpoint's HTTP status, when it answered. */
  readonly status?: number | undefined;
  readonly reason?: WebhookFailureReason | undefined;
}

/** Why `verifyWebhook` refused a request. */
export type WebhookVerifyFailure =
  | "missing_headers"
  | "invalid_timestamp"
  | "timestamp_out_of_range"
  | "invalid_signature"
  | "invalid_body";

export type WebhookVerifyResult =
  | {
      readonly ok: true;
      /** The `webhook-id`: store it to drop a redelivered message. */
      readonly id: string;
      readonly timestamp: Date;
      /** The parsed body: `{ type, timestamp, data }` for messages groundwork sends. */
      readonly payload: unknown;
    }
  | { readonly ok: false; readonly reason: WebhookVerifyFailure };

export interface VerifyWebhookOptions {
  /** The endpoint's secret, or several while rotating it. */
  readonly secret: string | readonly string[];
  /** The request's headers: a `Headers`, or Node's `request.headers`. */
  readonly headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>;
  /** The raw body, exactly as received: re-serialized JSON won't match the signature. */
  readonly body: string | Uint8Array;
  /** How far the timestamp may be from now. Defaults to `"5m"`. */
  readonly tolerance?: Duration | undefined;
  /** Defaults to now. */
  readonly now?: Date | undefined;
}
