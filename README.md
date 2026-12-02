# Social Media Studio

One blog post in → one variant per platform (Discord, X-style, LinkedIn-style) → a human approves
each variant → a durable scheduler publishes each approved variant **exactly once** through one
`SocialPublisher` adapter interface. Discord (webhook) is the real free target; X and LinkedIn are mock adapters.
A Telegram adapter is also included as a second real option.

FlyRank Internship · Backend Track · Capstone. Stack: Node.js 22.13+ · Express · SQLite (built-in `node:sqlite`, no native build step).
No Redis, no paid services, no AI required (template generator).

## Architecture

```
[blog post: URL or markdown]
        |
        v
 ingest + store (posts) ---> variant generator ---> constraint validation (profiles.js)
                                     |                    | blocked -> 422, names the rule
                                     v                    v
              review workflow: draft -> approved | rejected   (edit -> back to draft)
                                     |
                                     v   only "approved" can be scheduled (else 409)
              schedules = durable job store in SQLite (UNIQUE idempotency key = variant+slot)
                                     |
                                     v   worker: claim with lease -> intent -> publish -> record
              SocialPublisher interface   (routing by config: PUBLISHER_<PLATFORM>=adapter)
                +-- DiscordPublisher       (real, default)
                +-- TelegramPublisher      (real, optional)
                +-- MockXPublisher         (records to mock_posts, preview /mock/mock_x)
                +-- MockLinkedInPublisher  (records to mock_posts, preview /mock/mock_linkedin)
                                     |
                                     v
              deliveries (UNIQUE key) + publish_attempts  ->  /history : one slot = one post
```

Details, data model and the publish algorithm: [DESIGN.md](DESIGN.md). Proofs: [EVIDENCE.md](EVIDENCE.md).

## Run it

Requires Node.js 22.13 or newer (tested on Node 24.14, Windows 11). Check with `node -v`.

```bash
git clone https://github.com/abdullahasif-data/flyrank-capstone-social-studio.git
cd flyrank-capstone-social-studio
cp .env.example .env        # Windows PowerShell: copy .env.example .env
npm install
npm start                   # API + embedded scheduler worker on http://localhost:3000
```

Seed sample data (in a second terminal):

```bash
npm run seed                # ingests sample/post.md and generates 3 draft variants
```

Or with Docker (optional, needs Docker Desktop running): `docker compose up --build` then `docker compose exec app npm run seed`.

Other commands: `npm test` (17 tests covering every probe) · `npm run demo:crash` (kill-and-restart
proof, uses its own DB and mocks only) · `npm run worker` (standalone worker; start the API with
`RUN_WORKER=false` to run them as separate processes).

### Real Discord target (probe 4) — free, email sign-up, no bot needed
1. In Discord, create your own server (**+** → *Create My Own*).
2. On a text channel: **Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL**.
3. In `.env`: `DISCORD_WEBHOOK_URL=<that URL>`. Restart `npm start`.

Without a webhook URL the discord adapter fails cleanly ("must be set in .env") and retries with
backoff; nothing crashes. To run everything on mocks, set `PUBLISHER_DISCORD=mock_x`.

Optional Telegram instead: set `PLATFORMS=telegram,x,linkedin`, `TELEGRAM_BOT_TOKEN` (from @BotFather)
and `TELEGRAM_CHAT_ID=@your_channel` (bot added as channel admin).

## Walkthrough (the six acceptance probes)

Examples use `curl` (Git Bash / macOS / Linux). On Windows PowerShell use `curl.exe` and escape quotes,
or use any HTTP client. Base URL: `http://localhost:3000`.

```bash
# Probe 1 — ingest + generate (or: npm run seed)
curl -X POST localhost:3000/api/posts -H "content-type: application/json" \
     -d '{"markdown":"# Shipping Faster With Small Pull Requests\n\nSmall pull requests get reviewed faster and break production less often. Reviewers can hold the whole change in their head. Teams that keep pull requests small also deploy more often. Start by splitting refactoring from behaviour changes."}'
curl -X POST localhost:3000/api/posts/1/generate -H "content-type: application/json" -d '{}'
#   -> {"variants":[discord, x, linkedin ...], "blocked":[]}
#   (A very short post gets its linkedin variant blocked with linkedin.min_length — that is enforcement.)
#   If you ran `npm run seed` first, the IDs below are different: list them with GET /api/posts/1/variants
# Ingest by URL instead: -d '{"url":"https://example.com/blog/post"}'

# Probe 2 — a rule-breaking variant is blocked before review (HTTP 422, names the rule)
curl -X POST localhost:3000/api/variants -H "content-type: application/json" \
     -d '{"post_id":1,"platform":"x","text":"BIGGEST launch ever!!! Click here #a #b #c"}'

# Probe 3 — scheduling an unapproved (draft) variant -> HTTP 409
curl -X POST localhost:3000/api/variants/1/schedule -H "content-type: application/json" -d '{"in_minutes":2}'

# Probe 4 — approve the discord variant (id 1 after seed) and schedule it 2 minutes out
curl -X POST localhost:3000/api/variants/1/approve
curl -X POST localhost:3000/api/variants/1/schedule -H "content-type: application/json" -d '{"in_minutes":2}'
#   wait ~2 min, then open http://localhost:3000/history -> "Live link" = https://discord.com/channels/<server>/<channel>/<msg>

# Idempotency — call publish-now repeatedly: one post, the rest are "already_published"
curl -X POST localhost:3000/api/schedules/1/publish-now

# Probe 5 — automated: kill the worker right after a send (before recording), restart, count
npm run demo:crash
#   Manual: set WORKER_DELAY_BETWEEN_JOBS_MS=10000, schedule several approved variants,
#   Ctrl+C the server mid-batch, run npm start again, check /history: one success per slot.

# Probe 6 — adapter swap by configuration only: in .env set PUBLISHER_DISCORD=mock_x,
#   restart, approve + schedule a discord variant -> it lands in http://localhost:3000/mock/mock_x
```

Useful views: `/history` (publish history), `/mock/mock_x`, `/mock/mock_linkedin` (mock previews),
`/api/config` (profiles + adapter routing), `/api/schedules`.

## Project layout
```
src/config.js        env config            src/publish.js     idempotent publish engine
src/db.js            schema (SQLite)       src/worker.js      durable scheduler worker
src/profiles.js      constraint profiles   src/studio.js      posts, variants, review, scheduling
src/validate.js      profile enforcement   src/app.js         HTTP API + history/preview pages
src/generator.js     template generator    src/publishers/    SocialPublisher + adapters + registry
src/ingest.js        URL / markdown ingest test/               node:test suite
```

## Known limitations
- **Discord webhooks / Telegram cannot confirm delivery after a crash.** Neither can search past
  messages by our idempotency key, so if a
  worker dies *during* the HTTP call (or the call times out), the job goes to `needs_review` instead of
  being re-sent. An operator checks the channel and calls
  `POST /api/schedules/:id/resolve` with `{"outcome":"published"}` or `{"outcome":"not_published"}`.
  Mock adapters support `lookup()` and reconcile automatically. This is a deliberate at-most-once choice.
- Text generation is template-based (no AI); quality is "honest summary", not copywriting.
- URL ingestion is a lightweight HTML-to-text extractor; JavaScript-rendered pages are not supported.
- Hashtags are part of the text; X length counts characters, not X's weighted URL length.
- No authentication — run locally / on a trusted network.
- SQLite = single-node. Several worker processes on one machine are safe (atomic claims + leases),
  workers on different machines are not.
