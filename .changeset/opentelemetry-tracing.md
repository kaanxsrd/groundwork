---
"@vantedev/groundwork": minor
---

**Tracing with OpenTelemetry.** Pass your `@opentelemetry/api`, and groundwork records spans in your app's traces:

```ts
import * as otel from "@opentelemetry/api";

const gw = createGroundwork({ db, tables, secret, opentelemetry: otel });
```

- Jobs: an `enqueue <type>` producer span per `enqueue()` or `enqueueMany()`, and a `process <type>` consumer span per attempt, with OpenTelemetry's messaging attributes and the outcome. A run continues the trace of the request that enqueued it, through a new nullable `trace_context` column on `jobs`; until the migration adds it, jobs work as before and runs start traces of their own.
- `groundwork.rate_limit.check`, `groundwork.api_key.verify`, `groundwork.idempotency.handle` and `.run`, `groundwork.lock.run` and `.acquire`, and `groundwork.token.consume`, `.check` and `groundwork.code.consume`, with what happened as attributes. Spans never carry secrets, keys, tokens, codes or rate-limit subjects.
- groundwork doesn't depend on OpenTelemetry: it uses the module you pass. Each `create*` function takes the same option.

See [the tracing guide](https://groundwork.vante.app/docs/tracing).
