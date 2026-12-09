---
"@vantedev/groundwork": minor
---

**Quotas on counters:** `consume(subject, { limit, amount, tx })` counts a use only if the bucket's total stays within `limit`, in one statement, so uses at the same moment never get past it. It returns `{ allowed, used, limit, remaining, resetsAt }`, where `resetsAt` is when the bucket ends in the counter's time zone. `usage(subject, { limit })` gives the same without counting.

```ts
const generations = gw.counters.counter({ name: "ai.generations", period: "month" });
const quota = await generations.consume(org.id, { limit: PLANS[org.plan].generations });
if (!quota.allowed) return Response.json({ resetsAt: quota.resetsAt }, { status: 429 });
```
