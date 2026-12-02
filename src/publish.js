'use strict';
/**
 * The idempotent publish engine. Every publish (worker or manual) goes through publishSchedule().
 *
 * Guarantees, per idempotency key (= variant + slot):
 *  1. A schedule is CLAIMED atomically with a lease, so two workers never run the same job.
 *  2. If a delivery already exists for the key, nothing is sent again ("duplicate_skipped").
 *  3. A publish_intent row is written right BEFORE the adapter call. If a worker dies after
 *     that, the next worker finds the intent and asks the adapter (lookup) whether the post
 *     went out. If the adapter cannot tell (Discord webhook), the job is parked as needs_review
 *     instead of being re-sent: we prefer "at most once" over a duplicate post.
 *  4. Success = one transaction: delivery row + schedule done + variant published + history.
 */
const os = require('os');
const { now } = require('./db');
const { publisherFor, createPublisher } = require('./publishers');
const { httpError } = require('./ingest');

const defaultWorkerId = `${os.hostname()}:${process.pid}`;

function recordAttempt(db, s, adapter, workerId, result, { url = null, detail = null } = {}) {
  db.prepare(`INSERT INTO publish_attempts (schedule_id, idempotency_key, adapter, worker_id, result, external_url, detail, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(s.id, s.idempotency_key, adapter, workerId, result, url, detail, now());
}

function setSchedule(db, id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE schedules SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @updated_at WHERE id = @id`)
    .run({ ...fields, updated_at: now(), id });
}

/** Atomically take the job. Succeeds for a pending job or a claimed job whose lease expired. */
function claim(db, scheduleId, workerId, leaseMs) {
  const t = now();
  const info = db.prepare(`UPDATE schedules SET status = 'claimed', claimed_by = ?, lease_until = ?, updated_at = ?
      WHERE id = ? AND (status = 'pending' OR (status = 'claimed' AND lease_until < ?))`)
    .run(workerId, new Date(Date.now() + leaseMs).toISOString(), t, scheduleId, t);
  return info.changes === 1;
}

function recordSuccess(db, s, adapter, workerId, result, { reconciled = false } = {}) {
  db.transaction(() => {
    db.prepare(`INSERT OR IGNORE INTO deliveries (idempotency_key, schedule_id, adapter, external_id, external_url, created_at)
                VALUES (?, ?, ?, ?, ?, ?)`).run(s.idempotency_key, s.id, adapter, result.externalId, result.url, now());
    db.prepare('DELETE FROM publish_intents WHERE idempotency_key = ?').run(s.idempotency_key);
    setSchedule(db, s.id, { status: 'done', claimed_by: null, lease_until: null, last_error: null });
    db.prepare("UPDATE variants SET status = 'published', updated_at = ? WHERE id = ?").run(now(), s.variant_id);
    recordAttempt(db, s, adapter, workerId, 'success', {
      url: result.url, detail: reconciled ? 'reconciled after crash: adapter confirmed the post already exists' : null,
    });
  })();
}

const delivered = (db, key) => db.prepare('SELECT * FROM deliveries WHERE idempotency_key = ?').get(key);

/**
 * Publish one schedule. Safe to call any number of times, from any number of processes.
 * Returns { outcome, delivery?, error? }.
 */
async function publishSchedule(db, config, scheduleId, opts = {}) {
  const workerId = opts.workerId || defaultWorkerId;
  const hooks = opts.hooks || {};
  let s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(scheduleId);
  if (!s) throw httpError(404, `Schedule ${scheduleId} not found`);

  // Already delivered? Never send again.
  const existing = delivered(db, s.idempotency_key);
  if (existing) {
    recordAttempt(db, s, existing.adapter, workerId, 'duplicate_skipped', { url: existing.external_url, detail: 'idempotency key already delivered' });
    if (s.status !== 'done') setSchedule(db, s.id, { status: 'done', claimed_by: null, lease_until: null });
    return { outcome: 'already_published', delivery: existing };
  }

  if (!claim(db, s.id, workerId, config.worker.leaseMs)) {
    return { outcome: 'not_claimable', status: s.status };
  }
  s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(scheduleId);

  const variant = db.prepare('SELECT * FROM variants WHERE id = ?').get(s.variant_id);
  let adapter;
  try {
    adapter = publisherFor(variant.platform, { db, config });
  } catch (e) {
    setSchedule(db, s.id, { status: 'failed', claimed_by: null, lease_until: null, last_error: e.message });
    recordAttempt(db, s, 'none', workerId, 'failed', { detail: e.message });
    return { outcome: 'failed', error: e.message };
  }

  // Never publish anything that is not approved (it may have been rejected after scheduling).
  if (!['approved', 'published'].includes(variant.status)) {
    const msg = `variant is "${variant.status}", not approved`;
    setSchedule(db, s.id, { status: 'cancelled', claimed_by: null, lease_until: null, last_error: msg });
    recordAttempt(db, s, adapter.name, workerId, 'refused_not_approved', { detail: msg });
    return { outcome: 'refused', error: msg };
  }

  // A previous worker started this publish and died. Find out what happened before doing anything.
  const intent = db.prepare('SELECT * FROM publish_intents WHERE idempotency_key = ?').get(s.idempotency_key);
  if (intent) {
    // Ask the adapter that was used at the time (config may have been swapped since).
    let prior = null;
    try { prior = createPublisher(intent.adapter, { db, config }); } catch { prior = null; }
    if (prior && prior.supportsLookup) {
      const found = await prior.lookup(s.idempotency_key);
      if (found) {
        recordSuccess(db, s, prior.name, workerId, found, { reconciled: true });
        return { outcome: 'published', reconciled: true, delivery: delivered(db, s.idempotency_key) };
      }
      db.prepare('DELETE FROM publish_intents WHERE idempotency_key = ?').run(s.idempotency_key); // proven not sent
    } else {
      const msg = `previous attempt via ${intent.adapter} (started ${intent.started_at}) ended without a result and the adapter cannot confirm delivery; not re-sending to avoid a duplicate. Check the channel, then POST /api/schedules/${s.id}/resolve`;
      setSchedule(db, s.id, { status: 'needs_review', claimed_by: null, lease_until: null, last_error: msg });
      recordAttempt(db, s, intent.adapter, workerId, 'uncertain', { detail: msg });
      return { outcome: 'needs_review', error: msg };
    }
  }

  db.prepare('INSERT INTO publish_intents (idempotency_key, schedule_id, adapter, started_at) VALUES (?, ?, ?, ?)')
    .run(s.idempotency_key, s.id, adapter.name, now());
  setSchedule(db, s.id, { attempts: s.attempts + 1 });

  let result;
  try {
    result = await adapter.publish({ idempotencyKey: s.idempotency_key, text: variant.text, platform: variant.platform, variantId: variant.id });
  } catch (e) {
    if (e.definite) {
      // Certainly not posted: clear the intent and retry later with backoff.
      db.prepare('DELETE FROM publish_intents WHERE idempotency_key = ?').run(s.idempotency_key);
      const attempts = s.attempts + 1;
      const giveUp = attempts >= config.worker.maxAttempts;
      const backoffMs = Math.min(30000 * 2 ** (attempts - 1), 15 * 60000);
      setSchedule(db, s.id, {
        status: giveUp ? 'failed' : 'pending',
        run_at: new Date(Date.now() + backoffMs).toISOString(),
        claimed_by: null, lease_until: null, last_error: e.message,
      });
      recordAttempt(db, s, adapter.name, workerId, 'failed', { detail: `${e.message}${giveUp ? ' (giving up)' : `; retry in ${backoffMs / 1000}s`}` });
      return { outcome: 'failed', error: e.message };
    }
    // Unknown outcome (timeout): keep the intent and do NOT auto-retry.
    setSchedule(db, s.id, { status: 'needs_review', claimed_by: null, lease_until: null, last_error: e.message });
    recordAttempt(db, s, adapter.name, workerId, 'uncertain', { detail: e.message });
    return { outcome: 'needs_review', error: e.message };
  }

  if (hooks.afterSend) hooks.afterSend(); // crash-simulation seam for the demo/tests
  recordSuccess(db, s, adapter.name, workerId, result);
  return { outcome: 'published', delivery: delivered(db, s.idempotency_key) };
}

/** Operator resolution for a needs_review job after checking the channel by hand. */
function resolveSchedule(db, scheduleId, { outcome, external_url: url } = {}) {
  const s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(scheduleId);
  if (!s) throw httpError(404, `Schedule ${scheduleId} not found`);
  if (s.status !== 'needs_review') throw httpError(409, `Schedule is "${s.status}", not needs_review`);
  const intent = db.prepare('SELECT * FROM publish_intents WHERE idempotency_key = ?').get(s.idempotency_key);
  const adapter = intent?.adapter || 'unknown';
  if (outcome === 'published') {
    recordSuccess(db, s, adapter, 'operator', { externalId: null, url: url || null });
  } else if (outcome === 'not_published') {
    db.transaction(() => {
      db.prepare('DELETE FROM publish_intents WHERE idempotency_key = ?').run(s.idempotency_key);
      setSchedule(db, s.id, { status: 'pending', run_at: now(), last_error: null });
      recordAttempt(db, s, adapter, 'operator', 'resolved_not_published', { detail: 'operator confirmed nothing was posted; re-queued' });
    })();
  } else {
    throw httpError(400, 'outcome must be "published" or "not_published"');
  }
  return db.prepare('SELECT * FROM schedules WHERE id = ?').get(scheduleId);
}

module.exports = { publishSchedule, resolveSchedule, claim };
