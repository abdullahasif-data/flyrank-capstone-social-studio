'use strict';
// Business logic: posts, variants, review workflow, scheduling. No adapter knowledge here.
const crypto = require('crypto');
const { now } = require('./db');
const { normalizeInput, httpError } = require('./ingest');
const { generateText } = require('./generator');
const { validateVariant } = require('./validate');
const { getProfile } = require('./profiles');

function getPost(db, id) {
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(id);
  if (!post) throw httpError(404, `Post ${id} not found`);
  return post;
}

function getVariant(db, id) {
  const v = db.prepare('SELECT * FROM variants WHERE id = ?').get(id);
  if (!v) throw httpError(404, `Variant ${id} not found`);
  return v;
}

async function ingestPost(db, input) {
  const p = await normalizeInput(input);
  const info = db.prepare('INSERT INTO posts (title, source_url, body_markdown, created_at) VALUES (?, ?, ?, ?)')
    .run(p.title, p.source_url, p.body_markdown, now());
  return getPost(db, info.lastInsertRowid);
}

function insertVariant(db, postId, platform, text) {
  const t = now();
  const info = db.prepare(`INSERT INTO variants (post_id, platform, text, status, created_at, updated_at)
                           VALUES (?, ?, ?, 'draft', ?, ?)`).run(postId, platform, text, t, t);
  return getVariant(db, info.lastInsertRowid);
}

/** Generate one variant per platform from the STORED post. Invalid ones never reach review. */
function generateVariants(db, postId, platforms) {
  const post = getPost(db, postId); // the single source of truth
  const variants = [];
  const blocked = [];
  for (const platform of platforms) {
    if (!getProfile(platform)) { blocked.push({ platform, violations: [{ rule: 'platform.unknown', message: `Unknown platform "${platform}"` }] }); continue; }
    const text = generateText(post, platform);
    const check = validateVariant(platform, text);
    if (check.ok) variants.push(insertVariant(db, post.id, platform, text));
    else blocked.push({ platform, text, violations: check.violations });
  }
  return { post_id: post.id, variants, blocked };
}

function assertValid(platform, text) {
  const check = validateVariant(platform, text);
  if (!check.ok) {
    throw httpError(422, `Variant blocked by constraint profile: ${check.violations.map((v) => v.rule).join(', ')}`,
      { violations: check.violations });
  }
}

/** Manually create a variant (e.g. a human-written one). Validated before it can reach review. */
function createVariant(db, { post_id: postId, platform, text }) {
  getPost(db, postId);
  assertValid(platform, text);
  return insertVariant(db, postId, platform, text);
}

/** Edit a variant's text. Re-validated; an edit sends the variant back to draft for re-review. */
function editVariant(db, id, { text }) {
  const v = getVariant(db, id);
  if (v.status === 'published') throw httpError(409, 'A published variant cannot be edited');
  assertValid(v.platform, text);
  db.transaction(() => {
    db.prepare("UPDATE variants SET text = ?, status = 'draft', review_note = NULL, updated_at = ? WHERE id = ?").run(text, now(), id);
    cancelPendingSchedules(db, id, 'variant edited; needs re-approval');
  })();
  return getVariant(db, id);
}

function approveVariant(db, id, { note } = {}) {
  const v = getVariant(db, id);
  if (!['draft', 'rejected'].includes(v.status)) throw httpError(409, `Cannot approve a variant with status "${v.status}"`);
  assertValid(v.platform, v.text); // defence in depth
  db.prepare("UPDATE variants SET status = 'approved', review_note = ?, updated_at = ? WHERE id = ?").run(note || null, now(), id);
  return getVariant(db, id);
}

function rejectVariant(db, id, { note } = {}) {
  const v = getVariant(db, id);
  if (!['draft', 'approved'].includes(v.status)) throw httpError(409, `Cannot reject a variant with status "${v.status}"`);
  db.transaction(() => {
    db.prepare("UPDATE variants SET status = 'rejected', review_note = ?, updated_at = ? WHERE id = ?").run(note || null, now(), id);
    cancelPendingSchedules(db, id, 'variant rejected');
  })();
  return getVariant(db, id);
}

function cancelPendingSchedules(db, variantId, reason) {
  db.prepare("UPDATE schedules SET status = 'cancelled', last_error = ?, updated_at = ? WHERE variant_id = ? AND status = 'pending'")
    .run(reason, now(), variantId);
}

const idempotencyKey = (variantId, slotAt) =>
  crypto.createHash('sha256').update(`variant:${variantId}|slot:${slotAt}`).digest('hex').slice(0, 32);

function parseSlot({ slot_at: slotAt, in_minutes: inMinutes } = {}) {
  let d;
  if (slotAt !== undefined) d = new Date(slotAt);
  else if (inMinutes !== undefined) d = new Date(Date.now() + Number(inMinutes) * 60000);
  else throw httpError(400, 'Provide "slot_at" (ISO date-time) or "in_minutes"');
  if (Number.isNaN(d.getTime())) throw httpError(400, 'slot_at / in_minutes is not a valid time');
  d.setUTCMilliseconds(0);
  return d.toISOString();
}

/**
 * Schedule an APPROVED variant into a time slot. Unapproved -> 409.
 * Same variant + same slot -> returns the existing schedule (idempotent request).
 */
function scheduleVariant(db, variantId, body) {
  const v = getVariant(db, variantId);
  if (v.status !== 'approved') {
    throw httpError(409, `Variant ${variantId} is "${v.status}"; only approved variants can be scheduled`);
  }
  const slotAt = parseSlot(body);
  const key = idempotencyKey(v.id, slotAt);
  const t = now();
  const info = db.prepare(`INSERT OR IGNORE INTO schedules
      (variant_id, slot_at, idempotency_key, status, run_at, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', ?, ?, ?)`).run(v.id, slotAt, key, slotAt, t, t);
  const schedule = db.prepare('SELECT * FROM schedules WHERE idempotency_key = ?').get(key);
  return { created: info.changes === 1, schedule };
}

module.exports = {
  ingestPost, getPost, getVariant, generateVariants, createVariant, editVariant,
  approveVariant, rejectVariant, scheduleVariant, idempotencyKey,
};
