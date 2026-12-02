'use strict';
const express = require('express');
const studio = require('./studio');
const { publishSchedule, resolveSchedule } = require('./publish');
const { profiles } = require('./profiles');
const { adapterNames } = require('./publishers');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#222}
table{border-collapse:collapse;width:100%;font-size:14px}td,th{border:1px solid #ddd;padding:6px;text-align:left;vertical-align:top}
th{background:#f4f4f4}.success{color:#0a7a2f;font-weight:600}.failed,.uncertain,.refused_not_approved{color:#b00020;font-weight:600}
.card{border:1px solid #ddd;border-radius:10px;padding:1rem;margin:1rem 0;white-space:pre-wrap}.muted{color:#777;font-size:12px}
nav a{margin-right:1rem}</style></head><body><nav><a href="/history">Publish history</a><a href="/mock/mock_x">Mock X</a><a href="/mock/mock_linkedin">Mock LinkedIn</a></nav><h1>${esc(title)}</h1>${body}</body></html>`;

const HISTORY_SQL = `SELECT a.id, a.created_at, a.result, a.adapter, a.external_url, a.detail, a.worker_id,
    s.id AS schedule_id, s.slot_at, s.status AS schedule_status, s.idempotency_key, v.id AS variant_id, v.platform, v.post_id
  FROM publish_attempts a JOIN schedules s ON s.id = a.schedule_id JOIN variants v ON v.id = s.variant_id`;

function createApp({ db, config }) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const id = (req) => Number(req.params.id);

  app.get('/health', (req, res) => res.json({ ok: true }));
  app.get('/', (req, res) => res.redirect('/history'));

  app.get('/api/config', (req, res) => res.json({
    platforms: config.platforms, publishers: config.publishers, adapters: adapterNames(), profiles,
    discord_configured: Boolean(config.discord.webhookUrl),
    telegram_configured: Boolean(config.telegram.token && config.telegram.chatId),
  }));

  // 1. Ingestion
  app.post('/api/posts', wrap(async (req, res) => res.status(201).json(await studio.ingestPost(db, req.body))));
  app.get('/api/posts', (req, res) => res.json(db.prepare('SELECT * FROM posts ORDER BY id DESC').all()));
  app.get('/api/posts/:id', (req, res) => res.json(studio.getPost(db, id(req))));

  // 2. Generation + validation
  app.post('/api/posts/:id/generate', (req, res) => {
    const platforms = Array.isArray(req.body?.platforms) && req.body.platforms.length ? req.body.platforms : config.platforms;
    res.status(201).json(studio.generateVariants(db, id(req), platforms));
  });
  app.get('/api/posts/:id/variants', (req, res) => {
    studio.getPost(db, id(req));
    res.json(db.prepare('SELECT * FROM variants WHERE post_id = ? ORDER BY id').all(id(req)));
  });
  app.post('/api/variants', (req, res) => res.status(201).json(studio.createVariant(db, req.body || {})));
  app.get('/api/variants/:id', (req, res) => res.json(studio.getVariant(db, id(req))));

  // 3. Review workflow
  app.patch('/api/variants/:id', (req, res) => res.json(studio.editVariant(db, id(req), req.body || {})));
  app.post('/api/variants/:id/approve', (req, res) => res.json(studio.approveVariant(db, id(req), req.body || {})));
  app.post('/api/variants/:id/reject', (req, res) => res.json(studio.rejectVariant(db, id(req), req.body || {})));

  // 5. Scheduling
  app.post('/api/variants/:id/schedule', (req, res) => {
    const { created, schedule } = studio.scheduleVariant(db, id(req), req.body || {});
    res.status(created ? 201 : 200).json({ created, schedule });
  });
  app.get('/api/schedules', (req, res) => res.json(db.prepare('SELECT * FROM schedules ORDER BY slot_at, id').all()));
  app.get('/api/schedules/:id', (req, res) => {
    const s = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id(req));
    if (!s) return res.status(404).json({ error: `Schedule ${id(req)} not found` });
    const history = db.prepare('SELECT * FROM publish_attempts WHERE schedule_id = ? ORDER BY id').all(s.id);
    const delivery = db.prepare('SELECT * FROM deliveries WHERE idempotency_key = ?').get(s.idempotency_key) || null;
    return res.json({ ...s, delivery, history });
  });
  // Publish right now through the same idempotent engine (repeat it: still one post).
  app.post('/api/schedules/:id/publish-now', wrap(async (req, res) => res.json(await publishSchedule(db, config, id(req)))));
  app.post('/api/schedules/:id/resolve', (req, res) => res.json(resolveSchedule(db, id(req), req.body || {})));

  // Publish history
  app.get('/api/history', (req, res) => res.json(db.prepare(`${HISTORY_SQL} ORDER BY a.id DESC LIMIT 500`).all()));
  app.get('/history', (req, res) => {
    const rows = db.prepare(`${HISTORY_SQL} ORDER BY a.id DESC LIMIT 500`).all();
    const sched = db.prepare(`SELECT s.*, v.platform, d.external_url FROM schedules s JOIN variants v ON v.id = s.variant_id
      LEFT JOIN deliveries d ON d.idempotency_key = s.idempotency_key ORDER BY s.slot_at DESC, s.id DESC LIMIT 200`).all();
    res.send(page('Publish history', `
      <h2>Schedules (one slot = one post)</h2>
      <table><tr><th>#</th><th>Variant</th><th>Platform</th><th>Slot (UTC)</th><th>Status</th><th>Attempts</th><th>Live link</th><th>Last error</th></tr>
      ${sched.map((s) => `<tr><td>${s.id}</td><td>${s.variant_id}</td><td>${esc(s.platform)}</td><td>${esc(s.slot_at)}</td><td>${esc(s.status)}</td><td>${s.attempts}</td>
      <td>${s.external_url ? `<a href="${esc(s.external_url)}">${esc(s.external_url)}</a>` : ''}</td><td class="muted">${esc(s.last_error)}</td></tr>`).join('')}</table>
      <h2>Every publish attempt</h2>
      <table><tr><th>#</th><th>Time (UTC)</th><th>Schedule</th><th>Variant</th><th>Adapter</th><th>Result</th><th>Link</th><th>Detail</th></tr>
      ${rows.map((r) => `<tr><td>${r.id}</td><td>${esc(r.created_at)}</td><td>${r.schedule_id}</td><td>${r.variant_id} (${esc(r.platform)})</td><td>${esc(r.adapter)}</td>
      <td class="${esc(r.result)}">${esc(r.result)}</td><td>${r.external_url ? `<a href="${esc(r.external_url)}">open</a>` : ''}</td><td class="muted">${esc(r.detail)}</td></tr>`).join('')}</table>`));
  });

  // Mock adapter previews
  app.get('/api/mock-posts', (req, res) => res.json(db.prepare('SELECT * FROM mock_posts ORDER BY id DESC').all()));
  app.get('/mock/:adapter', (req, res) => {
    const rows = db.prepare('SELECT * FROM mock_posts WHERE adapter = ? ORDER BY id DESC').all(req.params.adapter);
    res.send(page(`Mock preview: ${req.params.adapter}`, rows.length
      ? rows.map((r) => `<div class="card" id="post-${r.id}"><div class="muted">#${r.id} · ${esc(r.created_at)} · key ${esc(r.idempotency_key)}</div>\n${esc(r.text)}</div>`).join('')
      : '<p>Nothing posted through this mock yet.</p>'));
  });

  app.use((req, res) => res.status(404).json({ error: `No route ${req.method} ${req.path}` }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON' });
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    return res.status(status).json({ error: err.message, ...(err.violations ? { violations: err.violations } : {}) });
  });
  return app;
}

module.exports = { createApp };
