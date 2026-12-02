'use strict';
// Seed: ingest sample/post.md and generate one draft variant per configured platform.
const fs = require('fs');
const path = require('path');
const config = require('../src/config');
const { openDb } = require('../src/db');
const studio = require('../src/studio');

(async () => {
  const db = openDb(config.dbPath);
  const markdown = fs.readFileSync(path.join(__dirname, '..', 'sample', 'post.md'), 'utf8');
  const post = await studio.ingestPost(db, { markdown });
  const { variants, blocked } = studio.generateVariants(db, post.id, config.platforms);
  console.log(`Seeded post #${post.id}: "${post.title}"`);
  for (const v of variants) console.log(`  variant #${v.id}  ${v.platform.padEnd(9)} ${v.status}  (${[...v.text].length} chars)`);
  for (const b of blocked) console.log(`  BLOCKED ${b.platform}: ${b.violations.map((x) => x.rule).join(', ')}`);
  console.log(`\nNext: start the server (npm start) and open ${config.baseUrl}/api/posts/${post.id}/variants`);
})().catch((e) => { console.error(e); process.exit(1); });
