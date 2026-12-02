# Design — Social Media Studio

## Problem
Turn one blog post into one variant per social platform, have a human approve each variant,
and publish every approved variant at its time slot **exactly once** — even under retries,
timeouts and worker crashes — through one adapter interface that hides the platform.

## Constraint profiles (`src/profiles.js`, enforced in `src/validate.js`)

| Platform | Max length | Hashtags | Tone rules |
|---|---|---|---|
| `x` | 280 | 1–2 | "punchy": ≤1 `!`, ≤2 emoji, no ALL-CAPS words (5+ letters), no spam phrases |
| `linkedin` | 3000 (min 200) | 3–5 | "professional": ≤1 `!`, 0 emoji, no ALL-CAPS, no slang (`lol`, `omg`, `gonna`…) or spam phrases |
| `discord` | 2000 | 0–3 | "friendly": ≤3 `!`, ≤5 emoji, no ALL-CAPS, no `@everyone`/`@here`, no spam phrases |
| `telegram` | 4096 | 0–3 | "friendly": ≤3 `!`, ≤5 emoji, no ALL-CAPS, no spam phrases |

Every violation has a rule id such as `x.max_length` or `linkedin.tone.banned_phrase`.
A variant that fails is never stored, so it never reaches review.

## `SocialPublisher` interface (`src/publishers/SocialPublisher.js`)
```
publish({ idempotencyKey, text, platform, variantId }) -> { externalId, url }
lookup(idempotencyKey) -> { externalId, url } | null     // supportsLookup = true|false
throws PublishError { definite: true  }  -> certainly not posted, safe to retry
throws PublishError { definite: false }  -> outcome unknown (timeout)
```
Implementations: `DiscordPublisher` (real, webhook, default), `TelegramPublisher` (real, optional), `MockXPublisher`, `MockLinkedInPublisher`.
`src/publishers/index.js` is the only file that knows concrete classes; routing is config
(`PUBLISHER_<PLATFORM>=adapter`).

## Data model (SQLite, `src/db.js`)
- `posts` — the stored post (title, source_url, body_markdown). Single source of truth.
- `variants` — post_id, platform, text, `status ∈ draft|approved|rejected|published`.
- `schedules` — durable job store: variant_id, slot_at, **`idempotency_key` UNIQUE**
  (sha256 of variant + slot), status `pending|claimed|done|failed|needs_review|cancelled`,
  run_at, attempts, claimed_by, lease_until.
- `publish_intents` — written right before an adapter call; survives a crash = "outcome unknown".
- `deliveries` — one row per delivered key (UNIQUE) → one slot = one post.
- `publish_attempts` — publish history: every attempt and its result.
- `mock_posts` — what the mock adapters "posted" (UNIQUE per adapter + key).

## Publish algorithm (`src/publish.js`)
1. If `deliveries` has the key → record `duplicate_skipped`, stop.
2. Atomically claim the schedule (`pending`, or `claimed` with an expired lease).
3. Refuse if the variant is not approved.
4. If a `publish_intent` exists (previous worker died mid-call): ask that adapter's `lookup()`.
   Found → record success (reconciled). Not found → send. Adapter cannot look up (Discord, Telegram) →
   `needs_review`, never auto re-sent (at-most-once beats a duplicate).
5. Write intent → call adapter → in one transaction write delivery, mark done/published, history.
6. Definite error → clear intent, retry with exponential backoff (max `WORKER_MAX_ATTEMPTS`).
   Unknown error → `needs_review`.

## API surface
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/posts` | ingest `{markdown}` or `{url}` |
| POST | `/api/posts/:id/generate` | one variant per platform (`{platforms?}`) |
| GET | `/api/posts/:id/variants` | list variants |
| POST | `/api/variants` | create a manual variant (validated → 422 on rule break) |
| PATCH | `/api/variants/:id` | edit text (validated, back to draft) |
| POST | `/api/variants/:id/approve` · `/reject` | review |
| POST | `/api/variants/:id/schedule` | `{slot_at}` or `{in_minutes}`; 409 unless approved |
| GET | `/api/schedules`, `/api/schedules/:id` | job store + per-schedule history |
| POST | `/api/schedules/:id/publish-now` | publish through the idempotent engine |
| POST | `/api/schedules/:id/resolve` | operator resolves a `needs_review` job |
| GET | `/api/history`, `/history` | publish history (JSON / HTML) |
| GET | `/mock/:adapter` | mock adapter preview |

## Non-goals
- No image generation, analytics or engagement tracking.
- No real X / LinkedIn / Instagram accounts — those are mock adapters by design.
- No multi-tenant auth; the API is single-user and unauthenticated (run it locally).
