---
"@vantedev/groundwork": minor
---

Smaller additions:

- **Pages:** `jobs.list()` and `apiKeys.list()` take `after`, the last record of the previous page: `list({ ...filter, after: page.at(-1) })`. Records created in the same millisecond are neither skipped nor repeated.
- **`jobs.list({ until })`:** jobs created before a time, to go with `since`.
- **A cost from `withRateLimit`'s key function:** return `{ subject, cost }` when a request uses more than one unit, such as a batch of events. Works in `/next` and `/http`.
- **`outageRetry`:** how long the rate limiter skips a store that failed before trying it again (default `"5s"`), on `createRateLimiter` and `createGroundwork`'s `rateLimit`.
- **`createRecordingLogger()`,** from `@vantedev/groundwork/testing`: a logger that keeps every line for assertions.
