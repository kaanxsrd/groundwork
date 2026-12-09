---
"@vantedev/groundwork": patch
---

`runOnce()` no longer stops early when the last job in flight finishes while the worker is claiming: that job may have enqueued a follow-up, or freed a concurrency key, after the claim looked. The worker now claims once more before it returns.
