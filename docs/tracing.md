# Tracing with OpenTelemetry

Pass your `@opentelemetry/api` to `createGroundwork`, and groundwork records spans in the traces your app already sends: each job's enqueue and run, rate-limit checks, API key checks, idempotency, locks and one-time tokens. A job's run continues the trace of the request that enqueued it, so a slow receipt email shows up under the checkout that sent it, even when a worker ran it minutes later.

```ts
import * as otel from "@opentelemetry/api";

export const gw = createGroundwork({ db, tables, secret, opentelemetry: otel });
```

groundwork doesn't depend on OpenTelemetry. It uses the API module you pass, so the spans go wherever your SDK sends the rest: Vercel's traces through `@vercel/otel`, Honeycomb, Grafana Tempo, Jaeger. Without an SDK set up, the API's spans do nothing and cost next to nothing. Without the option, groundwork doesn't trace at all.

Each module also takes the option on its own: `createJobs({ …, opentelemetry: otel })`, `createRateLimiter`, `createApiKeys`, `createIdempotency`, `createLocks` and `createTokens`.

## Jobs

| Span | Kind | When |
| --- | --- | --- |
| `enqueue <type>` | producer | `enqueue()` and `enqueueMany()`, one span per call |
| `process <type>` | consumer | Each attempt at running a job, by `work()` or `runOnce()` |

When a job is enqueued, the enqueue span's context goes into the job's `trace_context` column (a `traceparent`, and `tracestate` or baggage if your propagator adds them). The run's span is a child of it, in the same trace. Spans your handler starts, and the database and `fetch` spans your instrumentations make, nest under the run. A schedule's runs have no enqueue, so each starts a trace of its own.

The attributes follow OpenTelemetry's messaging conventions:

- `messaging.system`: `groundwork`.
- `messaging.operation.type`: `send` or `process`.
- `messaging.destination.name`: the job type.
- `messaging.message.id`: the job id.
- `messaging.batch.message_count`: the number of jobs, for `enqueueMany()`.
- `groundwork.job.created`: `false` when a `dedupeKey` matched a job already waiting.
- `groundwork.job.attempt`.
- `groundwork.job.outcome`: `completed`, `retried`, `failed` or `lost`.

A failed attempt sets the span's status to error and records the exception, also when the job will be retried.

`trace_context` came in 1.7: generate a migration and apply it. Until then, jobs work as before, and each run starts a trace of its own. With `replace: true`, the replaced job takes the trace of the enqueue that replaced it, since that's the payload it will run with.

## Other modules

| Span | Attributes |
| --- | --- |
| `groundwork.rate_limit.check` | `groundwork.rate_limit.rule`, `.cost`, `.allowed`, `.remaining`, and `.degraded` when the store was down |
| `groundwork.api_key.verify` | `groundwork.api_key.ok`, `.id` (the key's id, never the key), and `.reason` when it failed |
| `groundwork.idempotency.handle` | `http.response.status_code`, and `groundwork.idempotency.ran`: `false` when your handler didn't run (a replay, or a 400, 409 or 422 about the key) |
| `groundwork.idempotency.run` | `groundwork.idempotency.replayed`, or `.reason` |
| `groundwork.lock.run`, `groundwork.lock.acquire` | `groundwork.lock.name`, `.acquired`, and `.token` once acquired |
| `groundwork.token.consume`, `groundwork.token.check`, `groundwork.code.consume` | `groundwork.token.purpose`, `.ok`, and `.reason` when it didn't work |

An outcome such as a denied rate limit or an invalid key is an attribute, not an error: the span's status is only an error when the call throws. Spans never carry secrets, API keys, tokens, codes or rate-limit subjects. Lock names and API key ids are there as you gave them.

## In tests

Register the SDK's in-memory exporter, as groundwork's own tests do:

```ts
import * as otel from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

const exporter = new InMemorySpanExporter();
otel.trace.setGlobalTracerProvider(
  new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }),
);
otel.context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
otel.propagation.setGlobalPropagator(new W3CTraceContextPropagator());

// … then read exporter.getFinishedSpans()
```
