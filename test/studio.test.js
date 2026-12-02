'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { SAMPLE, startApi, fakeTelegram, fakeDiscord, approvedSchedule } = require('./helpers');
const { publishSchedule } = require('../src/publish');
const { runOnce } = require('../src/worker');
const { validateVariant } = require('../src/validate');
const { SocialPublisher } = require('../src/publishers/SocialPublisher');
const { createPublisher, adapterNames } = require('../src/publishers');

const successes = (db, scheduleId) => db.prepare("SELECT COUNT(*) n FROM publish_attempts WHERE schedule_id = ? AND result = 'success'").get(scheduleId).n;
const mockPosts = (db, key) => db.prepare('SELECT COUNT(*) n FROM mock_posts WHERE idempotency_key = ?').get(key).n;

test('probe 1: ingest a post -> one valid variant per configured platform', async () => {
  const api = await startApi();
  try {
    const post = await api.call('POST', '/api/posts', { markdown: SAMPLE });
    assert.equal(post.status, 201);
    assert.match(post.body.title, /Idempotent Publishing/);
    const gen = await api.call('POST', `/api/posts/${post.body.id}/generate`, {});
    assert.equal(gen.status, 201);
    assert.deepEqual(gen.body.blocked, []);
    assert.deepEqual(gen.body.variants.map((v) => v.platform).sort(), ['discord', 'linkedin', 'telegram', 'x']);
    for (const v of gen.body.variants) {
      assert.equal(v.status, 'draft');
      assert.ok(validateVariant(v.platform, v.text).ok, `${v.platform} variant must pass its profile`);
    }
    const texts = new Set(gen.body.variants.map((v) => v.text));
    assert.equal(texts.size, 4, 'variants differ per platform');
  } finally { await api.close(); }
});

test('ingest by URL stores the fetched post as the source of truth', async () => {
  const site = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end('<html><head><title>T</title></head><body><nav>menu</nav><article><h1>Hello &amp; welcome</h1><p>This is the first paragraph of a real blog post about scheduling.</p><script>x()</script></article></body></html>');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const api = await startApi();
  try {
    const url = `http://127.0.0.1:${site.address().port}/post`;
    const r = await api.call('POST', '/api/posts', { url });
    assert.equal(r.status, 201);
    assert.equal(r.body.title, 'Hello & welcome');
    assert.equal(r.body.source_url, url);
    assert.match(r.body.body_markdown, /first paragraph/);
    assert.doesNotMatch(r.body.body_markdown, /menu|x\(\)/);
    assert.equal((await api.call('POST', '/api/posts', {})).status, 400);
  } finally { await api.close(); site.close(); }
});

test('probe 2: a rule-breaking variant is blocked with an error naming the rule', async () => {
  const api = await startApi();
  try {
    const post = (await api.call('POST', '/api/posts', { markdown: SAMPLE })).body;
    const cases = [
      ['x', `${'a'.repeat(300)} #One`, 'x.max_length'],
      ['x', 'Short post #one #two #three', 'x.max_hashtags'],
      ['x', 'No hashtags at all here', 'x.min_hashtags'],
      ['x', 'Great news!!! #launch', 'x.tone.max_exclamations'],
      ['linkedin', `${'Professional update about our release. '.repeat(8)} lol #a #b #c`, 'linkedin.tone.banned_phrase'],
      ['telegram', 'This is MASSIVE news for everyone', 'telegram.tone.no_shouting'],
    ];
    for (const [platform, text, rule] of cases) {
      const r = await api.call('POST', '/api/variants', { post_id: post.id, platform, text });
      assert.equal(r.status, 422, `${rule} should be blocked`);
      assert.match(r.body.error, new RegExp(rule.replace(/\./g, '\\.')));
      assert.ok(r.body.violations.some((v) => v.rule === rule));
    }
    // An edit that breaks a rule is also blocked and leaves the variant unchanged.
    const v = (await api.call('POST', `/api/posts/${post.id}/generate`, { platforms: ['x'] })).body.variants[0];
    const bad = await api.call('PATCH', `/api/variants/${v.id}`, { text: 'x'.repeat(400) });
    assert.equal(bad.status, 422);
    assert.equal((await api.call('GET', `/api/variants/${v.id}`)).body.text, v.text);
    // Nothing blocked reached review.
    assert.equal(api.db.prepare('SELECT COUNT(*) n FROM variants').get().n, 1);
  } finally { await api.close(); }
});

test('probe 3: scheduling an unapproved variant is refused with 4xx; approved works', async () => {
  const api = await startApi();
  try {
    const post = (await api.call('POST', '/api/posts', { markdown: SAMPLE })).body;
    const [v] = (await api.call('POST', `/api/posts/${post.id}/generate`, { platforms: ['x'] })).body.variants;
    const refused = await api.call('POST', `/api/variants/${v.id}/schedule`, { in_minutes: 2 });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /only approved variants can be scheduled/);

    await api.call('POST', `/api/variants/${v.id}/reject`, { note: 'off-brand' });
    assert.equal((await api.call('POST', `/api/variants/${v.id}/schedule`, { in_minutes: 2 })).status, 409);

    assert.equal((await api.call('POST', `/api/variants/${v.id}/approve`)).body.status, 'approved');
    const ok = await api.call('POST', `/api/variants/${v.id}/schedule`, { slot_at: '2030-01-01T10:00:00Z' });
    assert.equal(ok.status, 201);
    const again = await api.call('POST', `/api/variants/${v.id}/schedule`, { slot_at: '2030-01-01T10:00:00.000Z' });
    assert.equal(again.status, 200, 'same variant+slot returns the existing schedule');
    assert.equal(again.body.schedule.id, ok.body.schedule.id);

    // Editing sends it back to draft and cancels the pending schedule.
    const edited = await api.call('PATCH', `/api/variants/${v.id}`, { text: 'A fresh human edit of the post #Edited' });
    assert.equal(edited.body.status, 'draft');
    assert.equal(api.db.prepare('SELECT status FROM schedules WHERE id = ?').get(ok.body.schedule.id).status, 'cancelled');
  } finally { await api.close(); }
});

test('an unapproved variant never goes out, even if a schedule row exists', async () => {
  const api = await startApi();
  try {
    const { variant, schedule } = await approvedSchedule(api, 'x', { in_minutes: -1 });
    api.db.prepare("UPDATE variants SET status = 'draft' WHERE id = ?").run(variant.id); // bypass the API on purpose
    api.db.prepare("UPDATE schedules SET status = 'pending' WHERE id = ?").run(schedule.id);
    const r = await publishSchedule(api.db, api.config, schedule.id);
    assert.equal(r.outcome, 'refused');
    assert.equal(mockPosts(api.db, schedule.idempotency_key), 0);
  } finally { await api.close(); }
});

test('probe 4: real adapter (Telegram) publishes and the record links to the live message', async () => {
  const tg = await fakeTelegram('ok');
  const api = await startApi({ publishers: { telegram: 'telegram' }, telegram: { apiBase: tg.apiBase, chatId: '@my_channel' } });
  try {
    const { schedule } = await approvedSchedule(api, 'telegram', { in_minutes: -1 });
    const results = await runOnce(api.db, api.config, { workerId: 'test' });
    assert.equal(results[0].outcome, 'published');
    assert.equal(tg.calls, 1);
    const detail = (await api.call('GET', `/api/schedules/${schedule.id}`)).body;
    assert.equal(detail.status, 'done');
    assert.equal(detail.delivery.external_url, 'https://t.me/my_channel/41');
    assert.equal(detail.history[0].result, 'success');
  } finally { await api.close(); await tg.close(); }
});

test('idempotent publish: repeated publish-now calls create exactly one post', async () => {
  const api = await startApi();
  try {
    const { schedule, variant } = await approvedSchedule(api, 'x');
    const outcomes = [];
    for (let i = 0; i < 3; i++) outcomes.push((await api.call('POST', `/api/schedules/${schedule.id}/publish-now`)).body.outcome);
    assert.deepEqual(outcomes, ['published', 'already_published', 'already_published']);
    assert.equal(mockPosts(api.db, schedule.idempotency_key), 1);
    assert.equal(successes(api.db, schedule.id), 1);
    assert.equal((await api.call('GET', `/api/variants/${variant.id}`)).body.status, 'published');
    const hist = (await api.call('GET', '/api/history')).body.filter((h) => h.schedule_id === schedule.id).map((h) => h.result).sort();
    assert.deepEqual(hist, ['duplicate_skipped', 'duplicate_skipped', 'success']);
  } finally { await api.close(); }
});

test('idempotent publish: 5 concurrent attempts on the real adapter send one message', async () => {
  const tg = await fakeTelegram('ok');
  const api = await startApi({ publishers: { telegram: 'telegram' }, telegram: { apiBase: tg.apiBase } });
  try {
    const { schedule } = await approvedSchedule(api, 'telegram');
    await Promise.all(Array.from({ length: 5 }, (_, i) => publishSchedule(api.db, api.config, schedule.id, { workerId: `w${i}` })));
    assert.equal(tg.calls, 1);
    assert.equal(successes(api.db, schedule.id), 1);
  } finally { await api.close(); await tg.close(); }
});

test('probe 5: worker crash after send, before recording -> restart reconciles, zero duplicates', async () => {
  const api = await startApi({ worker: { leaseMs: 50 } });
  try {
    const { schedule } = await approvedSchedule(api, 'x', { in_minutes: -1 });
    const crash = new Error('SIMULATED CRASH');
    await assert.rejects(runOnce(api.db, api.config, { workerId: 'w1', hooks: { afterSend: () => { throw crash; } } })
      .then((r) => { if (r[0].outcome === 'error') throw crash; }), /SIMULATED CRASH/);
    assert.equal(mockPosts(api.db, schedule.idempotency_key), 1, 'the post went out before the crash');
    assert.equal(successes(api.db, schedule.id), 0, 'but the result was never recorded');

    await new Promise((r) => setTimeout(r, 80)); // lease expires
    const r2 = await runOnce(api.db, api.config, { workerId: 'w2' });
    assert.equal(r2[0].outcome, 'published');
    assert.equal(r2[0].reconciled, true);
    assert.equal(mockPosts(api.db, schedule.idempotency_key), 1);
    assert.equal(successes(api.db, schedule.id), 1);
    assert.equal((await runOnce(api.db, api.config, { workerId: 'w3' })).length, 0, 'nothing left to do');
  } finally { await api.close(); }
});

test('mid-batch crash: a restarted worker finishes the remaining jobs once each', async () => {
  const api = await startApi({ worker: { leaseMs: 50 } });
  try {
    const scheds = [];
    for (let i = 0; i < 4; i++) scheds.push((await approvedSchedule(api, 'linkedin', { in_minutes: -1 - i })).schedule);
    let sends = 0;
    const crash = () => { sends += 1; if (sends === 2) throw new Error('crash'); };
    await runOnce(api.db, api.config, { workerId: 'w1', hooks: { afterSend: crash } });
    await new Promise((r) => setTimeout(r, 80));
    await runOnce(api.db, api.config, { workerId: 'w2' });
    for (const s of scheds) {
      assert.equal(mockPosts(api.db, s.idempotency_key), 1);
      assert.equal(successes(api.db, s.id), 1);
    }
  } finally { await api.close(); }
});

test('Telegram timeout = unknown outcome -> parked for review, never re-sent automatically', async () => {
  const tg = await fakeTelegram('hang');
  const api = await startApi({ publishers: { telegram: 'telegram' }, telegram: { apiBase: tg.apiBase, timeoutMs: 200 }, worker: { leaseMs: 10 } });
  try {
    const { schedule } = await approvedSchedule(api, 'telegram', { in_minutes: -1 });
    const r = await runOnce(api.db, api.config, { workerId: 'w1' });
    assert.equal(r[0].outcome, 'needs_review');
    await new Promise((res) => setTimeout(res, 30));
    assert.equal((await runOnce(api.db, api.config, { workerId: 'w2' })).length, 0);
    assert.equal((await api.call('POST', `/api/schedules/${schedule.id}/publish-now`)).body.outcome, 'not_claimable');
    assert.equal(tg.calls, 1, 'sent at most once');
    // Operator checks the channel and confirms it was not posted -> re-queued and sent.
    tg.mode = 'ok';
    assert.equal((await api.call('POST', `/api/schedules/${schedule.id}/resolve`, { outcome: 'not_published' })).body.status, 'pending');
    assert.equal((await runOnce(api.db, api.config, { workerId: 'w3' }))[0].outcome, 'published');
    assert.equal(successes(api.db, schedule.id), 1);
  } finally { await api.close(); await tg.close(); }
});

test('Telegram definite error (400) -> recorded as failed and retried later with backoff', async () => {
  const tg = await fakeTelegram('error400');
  const api = await startApi({ publishers: { telegram: 'telegram' }, telegram: { apiBase: tg.apiBase } });
  try {
    const { schedule } = await approvedSchedule(api, 'telegram', { in_minutes: -1 });
    const r = await runOnce(api.db, api.config, { workerId: 'w1' });
    assert.equal(r[0].outcome, 'failed');
    const s = api.db.prepare('SELECT * FROM schedules WHERE id = ?').get(schedule.id);
    assert.equal(s.status, 'pending');
    assert.ok(s.run_at > new Date().toISOString(), 'retry is in the future');
    assert.match(s.last_error, /chat not found/);
  } finally { await api.close(); await tg.close(); }
});

test('probe 6: swapping telegram -> mock_x in config publishes the same campaign via the mock', async () => {
  const tg = await fakeTelegram('ok');
  const api = await startApi({ publishers: { telegram: 'telegram' }, telegram: { apiBase: tg.apiBase } });
  try {
    const { post } = await approvedSchedule(api, 'telegram', { slot_at: '2030-01-01T10:00:00Z' });
    // Config change only: no code outside the adapter registry is touched.
    api.config.publishers.telegram = 'mock_x';
    const v = (await api.call('GET', `/api/posts/${post.id}/variants`)).body.find((x) => x.platform === 'telegram');
    const s = (await api.call('POST', `/api/variants/${v.id}/schedule`, { slot_at: '2030-01-02T10:00:00Z' })).body.schedule;
    const r = (await api.call('POST', `/api/schedules/${s.id}/publish-now`)).body;
    assert.equal(r.outcome, 'published');
    assert.equal(r.delivery.adapter, 'mock_x');
    assert.equal(tg.calls, 0, 'the real channel was not called');
    assert.equal(mockPosts(api.db, s.idempotency_key), 1);
  } finally { await api.close(); await tg.close(); }
});

test('every adapter implements the SocialPublisher interface', () => {
  const { openDb } = require('../src/db');
  const { makeConfig } = require('./helpers');
  const deps = { db: openDb(':memory:'), config: makeConfig() };
  assert.ok(adapterNames().length >= 3);
  for (const name of adapterNames()) {
    const p = createPublisher(name, deps);
    assert.ok(p instanceof SocialPublisher, `${name} extends SocialPublisher`);
    assert.equal(typeof p.publish, 'function');
    assert.equal(typeof p.lookup, 'function');
    assert.equal(p.name, name);
  }
});

test('probe 4 (Discord): real webhook adapter publishes and the record links to the live message', async () => {
  const dc = await fakeDiscord('ok');
  const api = await startApi({ publishers: { discord: 'discord' }, discord: { webhookUrl: dc.webhookUrl } });
  try {
    const { schedule, variant } = await approvedSchedule(api, 'discord', { in_minutes: -1 });
    const results = await runOnce(api.db, api.config, { workerId: 'test' });
    assert.equal(results[0].outcome, 'published');
    assert.equal(dc.calls, 1);
    assert.equal(dc.contents[0], variant.text);
    const detail = (await api.call('GET', `/api/schedules/${schedule.id}`)).body;
    assert.equal(detail.status, 'done');
    assert.equal(detail.delivery.external_url, 'https://discord.com/channels/111/222/9001');
    // Repeat: still exactly one Discord message.
    assert.equal((await api.call('POST', `/api/schedules/${schedule.id}/publish-now`)).body.outcome, 'already_published');
    assert.equal(dc.calls, 1);
  } finally { await api.close(); await dc.close(); }
});

test('Discord: definite error retries later; timeout parks for review without re-sending', async () => {
  const dc = await fakeDiscord('error400');
  const api = await startApi({ publishers: { discord: 'discord' }, discord: { webhookUrl: dc.webhookUrl, timeoutMs: 200 } });
  try {
    const { schedule } = await approvedSchedule(api, 'discord', { in_minutes: -1 });
    assert.equal((await runOnce(api.db, api.config, { workerId: 'w1' }))[0].outcome, 'failed');
    assert.match(api.db.prepare('SELECT last_error FROM schedules WHERE id = ?').get(schedule.id).last_error, /empty message/);
    dc.mode = 'hang';
    api.db.prepare("UPDATE schedules SET run_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), schedule.id);
    assert.equal((await runOnce(api.db, api.config, { workerId: 'w2' }))[0].outcome, 'needs_review');
    assert.equal((await runOnce(api.db, api.config, { workerId: 'w3' })).length, 0);
    assert.equal(dc.calls, 2, 'one rejected call + one unknown call, never a blind re-send');
  } finally { await api.close(); await dc.close(); }
});

test('probe 6 (Discord): swapping discord -> mock_x in config publishes via the mock', async () => {
  const dc = await fakeDiscord('ok');
  const api = await startApi({ publishers: { discord: 'discord' }, discord: { webhookUrl: dc.webhookUrl } });
  try {
    const { variant } = await approvedSchedule(api, 'discord', { slot_at: '2030-01-01T10:00:00Z' });
    api.config.publishers.discord = 'mock_x'; // configuration change only
    const s = (await api.call('POST', `/api/variants/${variant.id}/schedule`, { slot_at: '2030-01-02T10:00:00Z' })).body.schedule;
    const r = (await api.call('POST', `/api/schedules/${s.id}/publish-now`)).body;
    assert.equal(r.outcome, 'published');
    assert.equal(r.delivery.adapter, 'mock_x');
    assert.equal(dc.calls, 0);
  } finally { await api.close(); await dc.close(); }
});
