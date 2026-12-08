---
"@vantedev/groundwork": patch
---

`work()` no longer sleeps through what happened while it waited on the database. An abort then made it resolve only after one more `pollInterval`, and a job that finished then (and set a retry or enqueued a follow-up) waited for the next poll. Both now take effect at once.
