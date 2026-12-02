'use strict';

/**
 * The one interface the application publishes through.
 *
 *   publish({ idempotencyKey, text, platform, variantId }) -> { externalId, url }
 *   lookup(idempotencyKey) -> { externalId, url } | null      (optional)
 *
 * publish() must throw a PublishError. `definite: true` means "certainly NOT posted"
 * (safe to retry). `definite: false` means "outcome unknown" (e.g. a timeout).
 *
 * lookup() lets the engine ask "did a post with this key already go out?" after a crash.
 * Adapters that cannot answer that question set supportsLookup = false.
 */
class SocialPublisher {
  constructor(name) {
    if (new.target === SocialPublisher) throw new TypeError('SocialPublisher is an interface');
    this.name = name;
  }

  get supportsLookup() { return false; }

  // eslint-disable-next-line no-unused-vars
  async publish(_message) { throw new Error(`${this.name}.publish() not implemented`); }

  // eslint-disable-next-line no-unused-vars
  async lookup(_idempotencyKey) { return null; }
}

class PublishError extends Error {
  constructor(message, { definite }) {
    super(message);
    this.name = 'PublishError';
    this.definite = Boolean(definite);
  }
}

module.exports = { SocialPublisher, PublishError };
