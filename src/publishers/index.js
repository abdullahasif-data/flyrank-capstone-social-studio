'use strict';
// Adapter registry. This is the ONLY place that knows concrete adapter classes.
// Business logic asks for "the publisher for platform X" and gets a SocialPublisher.
const { TelegramPublisher } = require('./TelegramPublisher');
const { DiscordPublisher } = require('./DiscordPublisher');
const { MockXPublisher, MockLinkedInPublisher } = require('./MockPublisher');

const factories = {
  discord: ({ config }) => new DiscordPublisher(config.discord),
  telegram: ({ config }) => new TelegramPublisher(config.telegram),
  mock_x: ({ db, config }) => new MockXPublisher({ db, baseUrl: config.baseUrl }),
  mock_linkedin: ({ db, config }) => new MockLinkedInPublisher({ db, baseUrl: config.baseUrl }),
};

const adapterNames = () => Object.keys(factories);

function createPublisher(name, deps) {
  const make = factories[name];
  if (!make) throw new Error(`Unknown adapter "${name}". Known: ${adapterNames().join(', ')}`);
  return make(deps);
}

/** Resolve the adapter configured for a platform (config.publishers[platform]). */
function publisherFor(platform, deps) {
  const name = deps.config.publishers[platform];
  if (!name) throw new Error(`No adapter configured for platform "${platform}"`);
  return createPublisher(name, deps);
}

module.exports = { createPublisher, publisherFor, adapterNames };
