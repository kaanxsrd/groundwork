---
"@vantedev/groundwork": minor
---

**Signed outbound webhooks, in `@vantedev/groundwork/webhooks` and as `gw.webhooks`.** Messages are queued as jobs (in your transaction if you like), signed the Standard Webhooks way with each endpoint's `whsec_…` secret, and retried with backoff for about a day:

```ts
const gw = createGroundwork({ db, tables, secret, webhooks: { resolve: (id) => findEndpoint(id), onFailure } });
await gw.webhooks.send(endpointId, { type: "order.paid", data: { orderId } }, { tx });
```

Endpoints stay in your own table: `resolve(endpointId)` returns `{ url, secret, headers }` at delivery time. A 410 answer, a deleted endpoint or an invalid URL ends a message at once, and `onFailure` hears of every message given up on. `checkUrl` lets you refuse URLs that point into your own network, and redirects aren't followed. `verifyWebhook`, `signWebhook` and `generateWebhookSecret` cover the receiving side and work with any Standard Webhooks sender or receiver. Deliveries are jobs of type `groundwork.webhook`, so `gw.jobs.get()` and `gw.jobs.list()` show their attempts. No new table.
