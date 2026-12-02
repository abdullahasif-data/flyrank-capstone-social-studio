'use strict';
const { SocialPublisher } = require('./SocialPublisher');

/**
 * Mock adapter: records what it WOULD post in the local database (mock_posts) and
 * exposes a preview page at /mock/<adapter>. The store is keyed by idempotency key,
 * so the mock itself is idempotent and can answer lookup().
 */
class MockPublisher extends SocialPublisher {
  constructor(name, { db, baseUrl }) {
    super(name);
    this.db = db;
    this.baseUrl = baseUrl;
  }

  get supportsLookup() { return true; }

  async publish({ idempotencyKey, text }) {
    this.db.prepare(`INSERT OR IGNORE INTO mock_posts (adapter, idempotency_key, text, created_at)
                     VALUES (?, ?, ?, ?)`).run(this.name, idempotencyKey, text, new Date().toISOString());
    return this.lookup(idempotencyKey);
  }

  async lookup(idempotencyKey) {
    const row = this.db.prepare('SELECT id FROM mock_posts WHERE adapter = ? AND idempotency_key = ?')
      .get(this.name, idempotencyKey);
    if (!row) return null;
    return { externalId: `${this.name}:${row.id}`, url: `${this.baseUrl}/mock/${this.name}#post-${row.id}` };
  }
}

class MockXPublisher extends MockPublisher {
  constructor(deps) { super('mock_x', deps); }
}

class MockLinkedInPublisher extends MockPublisher {
  constructor(deps) { super('mock_linkedin', deps); }
}

module.exports = { MockPublisher, MockXPublisher, MockLinkedInPublisher };
