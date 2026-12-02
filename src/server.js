'use strict';
const config = require('./config');
const { openDb } = require('./db');
const { createApp } = require('./app');
const { startWorker } = require('./worker');

const db = openDb(config.dbPath);
createApp({ db, config }).listen(config.port, () => {
  console.log(`Social Media Studio API on ${config.baseUrl}  (history: ${config.baseUrl}/history)`);
  console.log(`Adapters: ${Object.entries(config.publishers).map(([p, a]) => `${p}->${a}`).join(', ')}`);
  if (config.platforms.some((p) => config.publishers[p] === 'telegram') && !(config.telegram.token && config.telegram.chatId)) {
    console.warn('WARNING: telegram adapter selected but TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set in .env');
  }
  if (config.platforms.some((p) => config.publishers[p] === 'discord') && !config.discord.webhookUrl) {
    console.warn('WARNING: discord adapter selected but DISCORD_WEBHOOK_URL is not set in .env');
  }
  if (config.worker.enabled) startWorker(db, config);
  else console.log('Embedded worker disabled (RUN_WORKER=false); run `npm run worker` separately.');
});
