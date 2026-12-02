'use strict';
/**
 * Probe 5 demo: kill the worker in the middle of a batch, restart it, prove zero duplicates.
 *
 * Uses its own database (data/demo-crash.db) and mock adapters only, so it never touches
 * your real channel. Steps:
 *   1. Seed one post, approve 6 variants (2 per platform) and schedule them all "now".
 *   2. Run worker #1 with WORKER_CRASH_AFTER_SENDS=3: it hard-exits right after the 3rd
 *      adapter send, BEFORE recording the result (worst possible moment).
 *   3. Run worker #2 normally until the queue is empty.
 *   4. Count: successes per idempotency key, mock posts per key. Both must be exactly 1.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const dbPath = path.join(root, 'data', 'demo-crash.db');
for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });

const env = {
  ...process.env,
  DB_PATH: dbPath,
  PUBLISHER_DISCORD: 'mock_x', // demo never posts to a real channel
  PUBLISHER_TELEGRAM: 'mock_x',
  PUBLISHER_X: 'mock_x',
  PUBLISHER_LINKEDIN: 'mock_linkedin',
  WORKER_POLL_MS: '300',
  WORKER_DELAY_BETWEEN_JOBS_MS: '200',
  WORKER_LEASE_MS: '1500',
};

function runWorker(extraEnv, stopWhenIdleMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'src', 'worker.js')], { env: { ...env, ...extraEnv }, cwd: root });
    let idleTimer = null;
    const onLine = (d) => {
      process.stdout.write(`    ${d.toString().trim().split('\n').join('\n    ')}\n`);
      if (stopWhenIdleMs) { clearTimeout(idleTimer); idleTimer = setTimeout(() => child.kill(), stopWhenIdleMs); }
    };
    child.stdout.on('data', onLine);
    child.stderr.on('data', onLine);
    child.on('exit', (code) => { clearTimeout(idleTimer); resolve(code); });
  });
}

(async () => {
  process.env.DB_PATH = dbPath;
  Object.assign(process.env, env);
  const config = require('../src/config');
  const { openDb } = require('../src/db');
  const studio = require('../src/studio');
  const db = openDb(dbPath);

  const markdown = fs.readFileSync(path.join(root, 'sample', 'post.md'), 'utf8');
  const post = await studio.ingestPost(db, { markdown });
  const ids = [];
  for (let round = 0; round < 2; round++) {
    for (const v of studio.generateVariants(db, post.id, config.platforms).variants) {
      studio.approveVariant(db, v.id);
      studio.scheduleVariant(db, v.id, { in_minutes: -1 });
      ids.push(v.id);
    }
  }
  console.log(`1) Scheduled ${ids.length} approved variants (due now): ${ids.join(', ')}`);

  console.log('2) Worker #1 (will crash after the 3rd send, before recording it):');
  const code = await runWorker({ WORKER_CRASH_AFTER_SENDS: '3' }, 8000);
  console.log(`   worker #1 exited with code ${code}`);
  const mid = db.prepare("SELECT status, COUNT(*) n FROM schedules GROUP BY status").all();
  console.log(`   schedules after crash: ${mid.map((r) => `${r.status}=${r.n}`).join(', ')}`);

  console.log('3) Waiting for the crashed lease to expire, then worker #2 (normal):');
  await new Promise((r) => setTimeout(r, 1700));
  await runWorker({}, 2500);

  const perKey = db.prepare(`SELECT s.id, s.status,
      (SELECT COUNT(*) FROM publish_attempts a WHERE a.schedule_id = s.id AND a.result = 'success') AS successes,
      (SELECT COUNT(*) FROM mock_posts m WHERE m.idempotency_key = s.idempotency_key) AS posts
    FROM schedules s ORDER BY s.id`).all();
  console.log('4) Result per schedule:');
  console.table(perKey);
  const ok = perKey.every((r) => r.status === 'done' && r.successes === 1 && r.posts === 1);
  console.log(ok ? 'PASS: every slot published exactly once; zero duplicates.' : 'FAIL: duplicates or missing posts found.');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
