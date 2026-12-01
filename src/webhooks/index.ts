/**
 * `@vantedev/groundwork/webhooks`: signed outbound webhooks, the Standard Webhooks way. Messages
 * are queued as jobs (in your transaction if you like), signed with each endpoint's secret, and
 * retried with backoff; `verifyWebhook` checks them on the receiving side.
 *
 * ```ts
 * import { createWebhooks } from "@vantedev/groundwork/webhooks";
 *
 * const webhooks = createWebhooks({ jobs, resolve: (id) => findEndpoint(id) });
 * await webhooks.send(endpointId, { type: "order.paid", data: { orderId } }, { tx });
 * ```
 *
 * @module @vantedev/groundwork/webhooks
 */
export { generateWebhookSecret, signWebhook, verifyWebhook } from "./signing.ts";
export type {
  VerifyWebhookOptions,
  WebhookDelivery,
  WebhookEndpoint,
  WebhookFailure,
  WebhookFailureReason,
  WebhookMessage,
  WebhookSendOptions,
  WebhookSent,
  Webhooks,
  WebhooksOptions,
  WebhookVerifyFailure,
  WebhookVerifyResult,
} from "./types.ts";
export { createWebhooks } from "./webhooks.ts";
