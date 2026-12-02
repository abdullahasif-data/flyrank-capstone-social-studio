'use strict';
require('dotenv').config({ quiet: true });

const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

const config = {
  port: num(process.env.PORT, 3000),
  baseUrl: process.env.BASE_URL || `http://localhost:${num(process.env.PORT, 3000)}`,
  dbPath: process.env.DB_PATH || './data/studio.db',

  // Which platforms get a variant when a post is generated.
  platforms: (process.env.PLATFORMS || 'discord,x,linkedin')
    .split(',').map((s) => s.trim()).filter(Boolean),

  // Adapter routing: platform -> adapter name. Swapping an adapter is a config change only.
  publishers: {
    discord: process.env.PUBLISHER_DISCORD || 'discord',
    telegram: process.env.PUBLISHER_TELEGRAM || 'telegram',
    x: process.env.PUBLISHER_X || 'mock_x',
    linkedin: process.env.PUBLISHER_LINKEDIN || 'mock_linkedin',
  },

  discord: {
    webhookUrl: process.env.DISCORD_WEBHOOK_URL || '',
    timeoutMs: num(process.env.DISCORD_TIMEOUT_MS, 15000),
  },

  telegram: {
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
    apiBase: process.env.TELEGRAM_API_BASE || 'https://api.telegram.org',
    timeoutMs: num(process.env.TELEGRAM_TIMEOUT_MS, 15000),
  },

  worker: {
    enabled: process.env.RUN_WORKER !== 'false',
    pollMs: num(process.env.WORKER_POLL_MS, 5000),
    leaseMs: num(process.env.WORKER_LEASE_MS, 60000),
    batchSize: num(process.env.WORKER_BATCH_SIZE, 10),
    maxAttempts: num(process.env.WORKER_MAX_ATTEMPTS, 5),
    // Demo knobs (leave at 0 in normal use).
    delayBetweenJobsMs: num(process.env.WORKER_DELAY_BETWEEN_JOBS_MS, 0),
    crashAfterSends: num(process.env.WORKER_CRASH_AFTER_SENDS, 0),
  },
};

module.exports = config;
