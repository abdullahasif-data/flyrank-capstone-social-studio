'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');
const baseConfig = require('../src/config');

const SAMPLE = fs.readFileSync(path.join(__dirname, '..', 'sample', 'post.md'), 'utf8');

function makeConfig(overrides = {}) {
  return {
    ...baseConfig,
    baseUrl: 'http://localhost:0',
    platforms: ['discord', 'telegram', 'x', 'linkedin'],
    publishers: { discord: 'mock_x', telegram: 'mock_x', x: 'mock_x', linkedin: 'mock_linkedin', ...(overrides.publishers || {}) },
    discord: { webhookUrl: '', timeoutMs: 500, ...(overrides.discord || {}) },
    telegram: { token: 'TEST', chatId: '@test_channel', apiBase: 'http://127.0.0.1:1', timeoutMs: 500, ...(overrides.telegram || {}) },
    worker: { ...baseConfig.worker, leaseMs: 60000, maxAttempts: 5, delayBetweenJobsMs: 0, crashAfterSends: 0, ...(overrides.worker || {}) },
  };
}

/** Start the API on a random port against a fresh in-memory database. */
async function startApi(overrides) {
  const db = openDb(':memory:');
  const config = makeConfig(overrides);
  const server = http.createServer(createApp({ db, config }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
  return { db, config, base, call, close: () => new Promise((r) => server.close(r)) };
}

/** A fake Telegram Bot API. `mode` decides how sendMessage behaves. */
async function fakeTelegram(mode = 'ok') {
  const state = { calls: 0, mode };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      state.calls += 1;
      if (state.mode === 'hang') return; // never answer -> client timeout
      res.setHeader('content-type', 'application/json');
      if (state.mode === 'error400') {
        res.statusCode = 400;
        return res.end(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }));
      }
      const { chat_id: chatId, text } = JSON.parse(body);
      return res.end(JSON.stringify({ ok: true, result: { message_id: 40 + state.calls, text, chat: { id: -1001234567890, username: String(chatId).replace('@', '') } } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  state.apiBase = `http://127.0.0.1:${server.address().port}`;
  state.close = () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); };
  return state;
}

/** A fake Discord webhook (POST executes, GET returns the webhook object). */
async function fakeDiscord(mode = 'ok') {
  const state = { calls: 0, mode, contents: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') return res.end(JSON.stringify({ id: '555', guild_id: '111', channel_id: '222' }));
      state.calls += 1;
      if (state.mode === 'hang') return undefined;
      if (state.mode === 'error400') {
        res.statusCode = 400;
        return res.end(JSON.stringify({ message: 'Cannot send an empty message', code: 50006 }));
      }
      if (!req.url.includes('wait=true')) { res.statusCode = 204; return res.end(); }
      state.contents.push(JSON.parse(body).content);
      return res.end(JSON.stringify({ id: String(9000 + state.calls), channel_id: '222', content: JSON.parse(body).content }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  state.webhookUrl = `http://127.0.0.1:${server.address().port}/api/webhooks/555/secret-token`;
  state.close = () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); };
  return state;
}

/** Ingest sample, generate, approve the variant for `platform`, schedule it. */
async function approvedSchedule(api, platform = 'x', slot = { slot_at: '2030-01-01T10:00:00Z' }) {
  const post = (await api.call('POST', '/api/posts', { markdown: SAMPLE })).body;
  const gen = (await api.call('POST', `/api/posts/${post.id}/generate`, {})).body;
  const v = gen.variants.find((x) => x.platform === platform);
  await api.call('POST', `/api/variants/${v.id}/approve`);
  const sched = (await api.call('POST', `/api/variants/${v.id}/schedule`, slot)).body.schedule;
  return { post, variant: v, schedule: sched };
}

module.exports = { SAMPLE, makeConfig, startApi, fakeTelegram, fakeDiscord, approvedSchedule };
