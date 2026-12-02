'use strict';
// Durable scheduler worker. The job store is the `schedules` table in SQLite, so a restarted
// worker simply picks up where the previous one stopped. Run standalone: `npm run worker`.
const os = require('os');
const { now } = require('./db');
const { publishSchedule } = require('./publish');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dueJobs(db, limit) {
  const t = now();
  return db.prepare(`SELECT id FROM schedules
      WHERE (status = 'pending' AND run_at <= ?) OR (status = 'claimed' AND lease_until < ?)
      ORDER BY run_at, id LIMIT ?`).all(t, t, limit).map((r) => r.id);
}

/** Process one batch of due jobs. Returns the per-job outcomes. */
async function runOnce(db, config, { workerId, log = () => {}, hooks } = {}) {
  const ids = dueJobs(db, config.worker.batchSize);
  const results = [];
  for (const [i, id] of ids.entries()) {
    if (i > 0 && config.worker.delayBetweenJobsMs) await sleep(config.worker.delayBetweenJobsMs);
    try {
      const r = await publishSchedule(db, config, id, { workerId, hooks });
      log(`[worker ${workerId}] schedule ${id}: ${r.outcome}${r.reconciled ? " (reconciled after crash, not re-sent)" : ""}${r.delivery?.external_url ? ` -> ${r.delivery.external_url}` : ''}${r.error ? ` (${r.error})` : ''}`);
      results.push({ id, ...r });
    } catch (e) {
      log(`[worker ${workerId}] schedule ${id}: error ${e.message}`);
      results.push({ id, outcome: 'error', error: e.message });
    }
  }
  return results;
}

function startWorker(db, config, { log = console.log } = {}) {
  const workerId = `${os.hostname()}:${process.pid}`;
  let sends = 0;
  const hooks = {};
  if (config.worker.crashAfterSends > 0) {
    // Demo only: hard-kill the process right after the Nth adapter send, BEFORE the result is
    // recorded. This is the worst possible moment to crash.
    hooks.afterSend = () => {
      sends += 1;
      if (sends >= config.worker.crashAfterSends) {
        log(`[worker ${workerId}] SIMULATED CRASH after send #${sends} (result not recorded)`);
        process.exit(137);
      }
    };
  }
  let stopped = false;
  let busy = false;
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try { await runOnce(db, config, { workerId, log, hooks }); } catch (e) { log(`[worker] ${e.message}`); }
    busy = false;
  };
  log(`[worker ${workerId}] started; polling every ${config.worker.pollMs} ms`);
  tick();
  const timer = setInterval(tick, config.worker.pollMs);
  return { stop() { stopped = true; clearInterval(timer); }, tick };
}

module.exports = { runOnce, startWorker, dueJobs };

if (require.main === module) {
  const config = require('./config');
  const { openDb } = require('./db');
  startWorker(openDb(config.dbPath), config);
}
