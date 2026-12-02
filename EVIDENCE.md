# EVIDENCE

One proof per Requirements box. All output below is real, captured on Windows 11 / Node 24.14
(`npm test`, `npm run demo:crash`, and curl against `npm start`). Re-run any of it yourself.

## Full test suite — `npm test`
```
✔ probe 1: ingest a post -> one valid variant per configured platform
✔ ingest by URL stores the fetched post as the source of truth
✔ probe 2: a rule-breaking variant is blocked with an error naming the rule
✔ probe 3: scheduling an unapproved variant is refused with 4xx; approved works
✔ an unapproved variant never goes out, even if a schedule row exists
✔ probe 4: real adapter (Telegram) publishes and the record links to the live message
✔ idempotent publish: repeated publish-now calls create exactly one post
✔ idempotent publish: 5 concurrent attempts on the real adapter send one message
✔ probe 5: worker crash after send, before recording -> restart reconciles, zero duplicates
✔ mid-batch crash: a restarted worker finishes the remaining jobs once each
✔ Telegram timeout = unknown outcome -> parked for review, never re-sent automatically
✔ Telegram definite error (400) -> recorded as failed and retried later with backoff
✔ probe 6: swapping telegram -> mock_x in config publishes the same campaign via the mock
✔ every adapter implements the SocialPublisher interface
✔ probe 4 (Discord): real webhook adapter publishes and the record links to the live message
✔ Discord: definite error retries later; timeout parks for review without re-sending
✔ probe 6 (Discord): swapping discord -> mock_x in config publishes via the mock
ℹ tests 17
ℹ pass 17
ℹ fail 0
```

## 1. Ingestion — post stored, generation reads only the stored post
Tests: `probe 1: ingest a post -> one valid variant per configured platform`,
`ingest by URL stores the fetched post as the source of truth`.
`generateVariants()` (src/studio.js) loads the post row by id and passes only that row to the generator.
```
$ npm run seed
Seeded post #1: "Why Idempotent Publishing Matters for Social Media Teams"
  variant #1  discord   draft  (345 chars)
  variant #2  x         draft  (154 chars)
  variant #3  linkedin  draft  (685 chars)
```

## 2. Constraint profiles enforced by code — bad variant blocked, rule named
Test: `probe 2: a rule-breaking variant is blocked with an error naming the rule` (6 rule cases + a bad edit).
```
$ curl -X POST localhost:3000/api/variants -H "content-type: application/json" \
    -d '{"post_id":1,"platform":"x","text":"BIGGEST launch ever!!! Click here #a #b #c"}'
{"error":"Variant blocked by constraint profile: x.max_hashtags, x.tone.max_exclamations, x.tone.no_shouting, x.tone.banned_phrase","violations":[{"rule":"x.max_hashtags","message":"Text has 3 hashtags; the maximum is 2"},{"rule":"x.tone.max_exclamations","message":"Tone \"punchy\" allows at most 1 \"!\"; found 3"},{"rule":"x.tone.no_shouting","message":"Tone \"punchy\" forbids ALL-CAPS words: BIGGEST"},{"rule":"x.tone.banned_phrase","message":"Tone \"punchy\" forbids: \"click here\""}]}
HTTP 422
```

## 3. Review workflow — unapproved schedule refused with 4xx
Test: `probe 3: scheduling an unapproved variant is refused with 4xx; approved works`.
```
$ curl -X POST localhost:3000/api/variants/2/schedule -H "content-type: application/json" -d '{"in_minutes":2}'
{"error":"Variant 2 is \"draft\"; only approved variants can be scheduled"}
HTTP 409

$ curl -X POST localhost:3000/api/variants/2/approve
HTTP 200
$ curl -X POST localhost:3000/api/variants/2/schedule -H "content-type: application/json" -d '{"slot_at":"2030-01-01T10:00:00Z"}'
{"created":true,"schedule":{"id":1,"variant_id":2,"slot_at":"2030-01-01T10:00:00.000Z","idempotency_key":"b2a1883236854dceb597a9e6e28f4ff5","status":"pending", ...}}
HTTP 201
```
Also tested: `an unapproved variant never goes out, even if a schedule row exists` — the worker
re-checks the status at publish time and records `refused_not_approved`.

## 4. Adapter layer — one interface, one real target, two mocks; swap = config only
Test: `every adapter implements the SocialPublisher interface` (discord, telegram, mock_x, mock_linkedin).
Test: `probe 6 (Discord): swapping discord -> mock_x in config publishes via the mock` (and the same for telegram).
Live run (recorded before Discord became the default, using the telegram platform) after restarting with
`PUBLISHER_TELEGRAM=mock_x`, no code change. The same swap works with `PUBLISHER_DISCORD=mock_x`:
```
Adapters: telegram->mock_x, x->mock_x, linkedin->mock_linkedin
[worker DESKTOP-5DO80A9:23948] schedule 3: published -> http://localhost:3077/mock/mock_x#post-2

GET /api/history
│ id │ schedule │ platform   │ adapter    │ result              │ url                                        │
│ 5  │ 3        │ 'telegram' │ 'mock_x'   │ 'success'           │ 'http://localhost:3077/mock/mock_x#post-2' │
│ 4  │ 2        │ 'telegram' │ 'telegram' │ 'failed'            │ null  (before the swap, no token in .env)  │
│ 3  │ 1        │ 'x'        │ 'mock_x'   │ 'duplicate_skipped' │ 'http://localhost:3077/mock/mock_x#post-1' │
│ 2  │ 1        │ 'x'        │ 'mock_x'   │ 'duplicate_skipped' │ 'http://localhost:3077/mock/mock_x#post-1' │
│ 1  │ 1        │ 'x'        │ 'mock_x'   │ 'success'           │ 'http://localhost:3077/mock/mock_x#post-1' │
```
Real adapter: test `probe 4 (Discord): real webhook adapter publishes and the record links to the live message`
runs the real `DiscordPublisher` code against a local fake webhook and asserts the stored link
`https://discord.com/channels/111/222/9001` (Telegram has the same test with a `https://t.me/...` link).

**Live Discord proof:** _TODO — after setting `DISCORD_WEBHOOK_URL` in `.env`, approve + schedule the
discord variant and paste the `/history` row and the `https://discord.com/channels/...` link here._

## 5. Idempotent publish — same variant + slot never posts twice
Tests: `idempotent publish: repeated publish-now calls create exactly one post`,
`idempotent publish: 5 concurrent attempts on the real adapter send one message`.
```
$ for i in 1 2 3; do curl -s -X POST localhost:3000/api/schedules/1/publish-now; echo; done
{"outcome":"published","delivery":{"id":1,"idempotency_key":"b2a1883236854dceb597a9e6e28f4ff5","schedule_id":1,"adapter":"mock_x","external_id":"mock_x:1","external_url":"http://localhost:3077/mock/mock_x#post-1",...}}
{"outcome":"already_published","delivery":{"id":1,"idempotency_key":"b2a1883236854dceb597a9e6e28f4ff5",...}}
{"outcome":"already_published","delivery":{"id":1,"idempotency_key":"b2a1883236854dceb597a9e6e28f4ff5",...}}
```
History for schedule 1: `success`, `duplicate_skipped`, `duplicate_skipped` — and one mock post.

## 6. Durable scheduling — worker restart mid-batch, zero duplicates
Tests: `probe 5: worker crash after send, before recording -> restart reconciles, zero duplicates`,
`mid-batch crash: a restarted worker finishes the remaining jobs once each`,
`Telegram timeout = unknown outcome -> parked for review, never re-sent automatically`,
`Discord: definite error retries later; timeout parks for review without re-sending`.
```
$ npm run demo:crash
1) Scheduled 6 approved variants (due now): 1, 2, 3, 4, 5, 6
2) Worker #1 (will crash after the 3rd send, before recording it):
    [worker DESKTOP-5DO80A9:31236] started; polling every 300 ms
    [worker DESKTOP-5DO80A9:31236] schedule 1: published -> http://localhost:3000/mock/mock_x#post-1
    [worker DESKTOP-5DO80A9:31236] schedule 2: published -> http://localhost:3000/mock/mock_x#post-2
    [worker DESKTOP-5DO80A9:31236] SIMULATED CRASH after send #3 (result not recorded)
   worker #1 exited with code 137
   schedules after crash: claimed=1, done=2, pending=3
3) Waiting for the crashed lease to expire, then worker #2 (normal):
    [worker DESKTOP-5DO80A9:14472] started; polling every 300 ms
    [worker DESKTOP-5DO80A9:14472] schedule 3: published (reconciled after crash, not re-sent) -> http://localhost:3000/mock/mock_linkedin#post-3
    [worker DESKTOP-5DO80A9:14472] schedule 4: published -> http://localhost:3000/mock/mock_x#post-4
    [worker DESKTOP-5DO80A9:14472] schedule 5: published -> http://localhost:3000/mock/mock_x#post-5
    [worker DESKTOP-5DO80A9:14472] schedule 6: published -> http://localhost:3000/mock/mock_linkedin#post-6
4) Result per schedule:
│ id │ status │ successes │ posts │
│ 1  │ 'done' │ 1         │ 1     │
│ 2  │ 'done' │ 1         │ 1     │
│ 3  │ 'done' │ 1         │ 1     │
│ 4  │ 'done' │ 1         │ 1     │
│ 5  │ 'done' │ 1         │ 1     │
│ 6  │ 'done' │ 1         │ 1     │
PASS: every slot published exactly once; zero duplicates.
```
Schedule 3 was sent by worker #1, which died before recording it. Worker #2 found the
`publish_intent`, asked the adapter's `lookup()`, found the post and recorded it without re-sending.

## 7. Publish history — every attempt recorded with its result
Table `publish_attempts`; views `GET /api/history` (JSON), `GET /history` (HTML),
`GET /api/schedules/:id` (per-schedule history + delivery link). Results: `success`,
`duplicate_skipped`, `failed`, `uncertain`, `refused_not_approved`, `resolved_not_published`.
Example failed attempt (telegram without a token):
```
{"result":"failed","adapter":"telegram","detail":"TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set in .env; retry in 30s"}
```

## 8. Secrets clean
`.env` is in `.gitignore` from the first commit. `.env.example` lists every variable with placeholders.
```
$ git log --all --full-history -- .env
(no output: .env was never committed)
```

## 9. README
[README.md](README.md): what it does, architecture diagram, run steps (`npm install && npm start`,
or `docker compose up --build`), seed step (`npm run seed`), probe walkthrough, known limitations.
