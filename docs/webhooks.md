# Webhooks

Signed outbound webhooks: tell your users' servers when something happens, such as an order paid, a member verified or a giveaway ended. Messages are queued as jobs, in your transaction if you like, signed the [Standard Webhooks](https://www.standardwebhooks.com) way with each endpoint's secret, and retried with backoff for about a day. Receivers can check them with `verifyWebhook`, or with any Standard Webhooks library in any language.

```ts
const gw = createGroundwork({
  db,
  tables,
  secret,
  webhooks: {
    resolve: async (endpointId) => {
      const endpoint = await db.query.webhookEndpoints.findFirst({ where: eq(webhookEndpoints.id, endpointId) });
      return endpoint?.enabled ? { url: endpoint.url, secret: decrypt(endpoint.secret) } : null;
    },
    onFailure: (failure) => notifyOwner(failure.endpointId, failure.reason),
  },
});

await db.transaction(async (tx) => {
  const order = await markPaid(tx, orderId);
  await gw.webhooks.send(order.webhookEndpointId, { type: "order.paid", data: { orderId, total: order.total } }, { tx });
});
```

The jobs module delivers them, so run a worker (`gw.jobs.work()`, or `jobsRoute` on a cron). On its own: `createWebhooks({ jobs, resolve })` from `@vantedev/groundwork/webhooks`.

## Endpoints

Endpoints live in your own table: groundwork only asks `resolve(endpointId)` for `{ url, secret, headers }` when it delivers. A changed URL or secret applies to messages already queued, and an endpoint `resolve` no longer returns gets nothing more.

- **`url`**: `https:`, or `http:` for development.
- **`secret`**: from `generateWebhookSecret()`, a `whsec_…` string. Show it to the endpoint's owner once, and store it encrypted: anyone who has it can sign messages as you. To rotate, return `[newSecret, oldSecret]` for a while: messages are signed with both, and receivers accept either.
- **`headers`**: extra headers, such as the receiver's own token. They can't replace `content-type` or the `webhook-*` headers.

## Sending

`send(endpointId, { type, data, id }, { tx, delay })` queues one message and returns `{ id, endpointId, jobId, created }`. `sendMany(endpointIds, message, options)` queues the same message, with one id, for up to 1,000 endpoints in one statement.

- **`type`**: the event, such as `"order.paid"`.
- **`data`**: any JSON value. It's stored in the job until delivered, so leave secrets out.
- **`id`**: the message's `webhook-id`, which receivers use to drop a message they already handled. Defaults to a random `msg_…` id. Pass your event's own id to make sending safe to repeat: while a message with that id is queued for an endpoint, sending it again does nothing (`created: false`).
- **`tx`**: queue it in your transaction, so it's only sent if the change it announces commits.

The request is a `POST` with this JSON body, and `content-type`, `webhook-id`, `webhook-timestamp` (Unix seconds, of this attempt) and `webhook-signature` headers:

```json
{ "type": "order.paid", "timestamp": "2026-12-01T12:00:00.000Z", "data": { "orderId": 7, "total": 1999 } }
```

## Delivery and failures

An answer from 200 to 299 is a delivery. Anything else is a failed attempt, retried after 5 seconds, 5 minutes, 30 minutes, 2 hours, 5 hours, 10 hours and 10 hours: 8 attempts in about a day (`maxAttempts` and `backoff` change that). An attempt gets 15 seconds to answer (`timeout`, up to 5 minutes). Redirects aren't followed: they count as failures.

A message is given up on, and `onFailure` called with `{ endpointId, id, type, reason, message, attempt }`, when the following happens. It's called once, except that a worker stopping at that very moment can make it run again, so make what it does safe to repeat (disabling an endpoint twice is harmless).

| `reason` | |
| --- | --- |
| `attempts` | Every attempt failed. |
| `gone` | The endpoint answered 410 Gone, which means it wants no more messages: disable it. |
| `no_endpoint` | `resolve` returned nothing. |
| `invalid_endpoint` | The URL isn't `http:` or `https:`, `checkUrl` refused it, or the secret isn't a valid `whsec_…` secret. |

Each delivery is a job of type `groundwork.webhook`, so `gw.jobs.get(sent.jobId)` shows its attempts, its last error and its result (`{ delivered, status, reason }`). A message whose attempts ran out is a `failed` job. One given up on at once (`gone`, `no_endpoint`, `invalid_endpoint`) is a `completed` job whose result has `delivered: false`, since there was nothing to retry. For a dashboard of failures, record them in `onFailure`. Errors never include the URL, which can hold a token.

Messages to one endpoint aren't delivered in order: a retried message arrives after newer ones. Receivers should order by the body's `timestamp` when it matters.

## Endpoints your users enter

When users register their own endpoint URLs, a URL can point inside your network: `http://169.254.169.254/` (a cloud metadata service), `http://localhost:6379/`, an internal admin page. groundwork only allows `http:` and `https:`. Check the rest yourself:

- When a URL is registered, require `https:`, resolve its host, and refuse private, loopback and link-local addresses.
- `checkUrl` runs before each delivery, for rules on the URL itself: `https:` only, a list of allowed hosts, no IP literals. It can't make a DNS check safe: `fetch` looks the host up again afterwards, and a host that answers with a public address for the check and a private one for `fetch` (DNS rebinding) gets through.
- To check the address actually connected to, pass a `fetch` whose DNS lookup refuses anything that isn't public, **and** refuse URLs that hold an IP address: those never reach the lookup. On Node, with `npm install undici`:

```ts
import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

const internal = new BlockList(); // IPv4 ranges that aren't public
internal.addSubnet("0.0.0.0", 8);
internal.addSubnet("10.0.0.0", 8);
internal.addSubnet("100.64.0.0", 10);
internal.addSubnet("127.0.0.0", 8);
internal.addSubnet("169.254.0.0", 16); // cloud metadata
internal.addSubnet("172.16.0.0", 12);
internal.addSubnet("192.0.0.0", 24);
internal.addSubnet("192.168.0.0", 16);
internal.addSubnet("198.18.0.0", 15);
internal.addSubnet("224.0.0.0", 3);
const publicV6 = new BlockList(); // the only public IPv6 range; mapped IPv4 is outside it
publicV6.addSubnet("2000::", 3, "ipv6");
const tunnels = new BlockList(); // IPv6 that carries an IPv4 address
tunnels.addSubnet("2001::", 32, "ipv6");
tunnels.addSubnet("2002::", 16, "ipv6");

const isPublic = (address: string) =>
  isIP(address) === 4
    ? !internal.check(address)
    : publicV6.check(address, "ipv6") && !tunnels.check(address, "ipv6");

const publicOnly: LookupFunction = (hostname, options, callback) =>
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    const [first] = addresses ?? [];
    if (error || !first) return callback(error ?? new Error("No address"), []);
    if (!addresses.every(({ address }) => isPublic(address))) {
      return callback(new Error("Not a public address"), []);
    }
    if (options.all) callback(null, addresses);
    else callback(null, first.address, first.family);
  });
const dispatcher = new Agent({ connect: { lookup: publicOnly } });

export const safeWebhooks = {
  // Every spelling of an IPv4 address (2130706433, 0x7f.1) is 127.0.0.1 in url.hostname.
  checkUrl: (url: URL) =>
    url.protocol === "https:" && isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0,
  fetch: (url: URL, init: RequestInit) =>
    undiciFetch(url, { ...init, dispatcher } as never) as unknown as Promise<Response>,
};
// webhooks: { resolve, ...safeWebhooks }
```

  **This doesn't work on Bun.** Bun replaces `undici` with its own, which ignores `dispatcher`, so the lookup never runs and a host name that resolves to a private address is reached, without an error. On Bun, deliver from a worker that runs on Node, or through a network that can't reach anything internal.

- Best of all, whatever the runtime, send from a network that can't reach your internal services.

## Receiving

`verifyWebhook` checks a request from groundwork, or from anything else that signs the Standard Webhooks way:

```ts
import { verifyWebhook } from "@vantedev/groundwork/webhooks";

export async function POST(request: Request) {
  const body = await request.text(); // the raw body: re-serialized JSON won't match
  const result = verifyWebhook({ secret: process.env.WEBHOOK_SECRET!, headers: request.headers, body });
  if (!result.ok) return new Response(null, { status: 401 });
  if (await alreadyHandled(result.id)) return new Response(null, { status: 204 });
  const { type, data } = result.payload as { type: string; data: unknown };
  // …
  return new Response(null, { status: 204 });
}
```

It returns `{ ok: true, id, timestamp, payload }`, or `{ ok: false, reason }` with `missing_headers`, `invalid_timestamp`, `timestamp_out_of_range` (more than `tolerance`, 5 minutes by default, from now), `invalid_signature` or `invalid_body`. `headers` can be a `Headers` or Node's `request.headers`. Store `id` for a day or so to drop redeliveries: a message whose answer was lost is sent again with the same id. With groundwork on the receiving side too, [`gw.idempotency.run`](idempotency.md) does that: `await gw.idempotency.run({ scope: "webhooks", key: result.id, ttl: "2d" }, () => handle(result.payload))`.

`signWebhook({ id, timestamp, body, secret })` returns the `webhook-signature` header, for tests or for sending yourself.
