# BUILDLOG — AI usage log

Honest record of how AI was used on this capstone.

## Tools
- Claude Code (Anthropic) was used heavily: it drafted most of the code, the tests and the docs
  from the capstone brief. I reviewed the files, ran everything locally, and I am responsible for
  being able to explain each part.

## Where AI helped
- Turning the brief's requirements and six acceptance probes into a design (DESIGN.md) and a test list.
- The idempotency design: a UNIQUE idempotency key per variant + slot, a `deliveries` ledger,
  an atomic claim with a lease, and a `publish_intents` row written before the adapter call so a
  crash in the middle of a send is detected on restart.
- A node:test suite with a fake Discord webhook server, so the real adapter code path is tested
  without a real token.
- The `demo:crash` script that hard-kills a worker after a send and before the result is recorded.

## Where AI was wrong / what was changed
- The `npm test` script first used `node --test test/`, which fails on Node 24 (the folder was
  treated as a module path). Changed it to point at the test file.
- A test for the "no shouting" tone rule used the word `HUGE`, but the rule only flags ALL-CAPS
  words of 5+ letters, so the test failed. Changed the test input to `MASSIVE` (the rule stays as
  designed so short acronyms like API / URL are allowed).
- `GET /api/schedules/:id` returned the attempt list under the key `attempts`, which silently
  overwrote the schedule's numeric `attempts` counter. Renamed the list to `history`.
- The first README example post was too short: its LinkedIn variant was (correctly) blocked by
  `linkedin.min_length`, which would confuse a reviewer running probe 1. Replaced it with a longer post.
- The first draft of crash recovery asked the *currently configured* adapter whether the post
  existed. After an adapter swap that is the wrong adapter. Changed it to ask the adapter recorded
  in the intent row.
- The worker log did not say when a job was reconciled after a crash, so the demo output was
  unclear. Added "(reconciled after crash, not re-sent)" to the log line.
- The first version used the `better-sqlite3` package. It installed fine on my machine, but a
  fresh clone failed `npm ci` because it tried to compile native code and needed Visual Studio
  build tools. A reviewer would have hit that. Switched to Node's built-in `node:sqlite`
  (Node 22.13+), so there are no native dependencies, and re-ran all tests and the crash demo.
- I planned Telegram as the real target, but Telegram would not let me create an account (sign-up
  failed on both phone and laptop). The brief also allows a Discord webhook, so a `DiscordPublisher`
  was added. Nothing outside the adapter registry, config and profiles changed, which is the
  adapter seam doing its job. Telegram was then removed completely, since it could not be tested live.
- A shell heredoc used to write these docs broke on quoting; the files were written directly instead.

## Decisions I own
- A SQLite job table instead of BullMQ + Redis: one less service to run, and the job store is durable.
- At-most-once for Discord when the outcome is unknown (timeout or crash during the HTTP call):
  the job is parked as `needs_review` instead of risking a duplicate post. Documented in README.
- Template-based generation, no AI model: the brief grades enforcement, not copywriting.
