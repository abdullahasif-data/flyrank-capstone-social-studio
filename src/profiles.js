'use strict';
// Constraint profiles: the rules each platform's variant must satisfy.
// They are enforced by src/validate.js. Nothing reaches review without passing them.

const SPAM_PHRASES = ['click here', 'buy now', '100% guaranteed', 'act now', 'limited time offer'];

const profiles = {
  x: {
    label: 'X (Twitter) style',
    maxLength: 280,
    minHashtags: 1,
    maxHashtags: 2,
    tone: {
      name: 'punchy',
      maxExclamations: 1,
      maxEmoji: 2,
      allowShouting: false, // no ALL-CAPS words longer than 4 letters
      bannedPhrases: [...SPAM_PHRASES],
    },
  },
  linkedin: {
    label: 'LinkedIn style',
    maxLength: 3000,
    minLength: 200,
    minHashtags: 3,
    maxHashtags: 5,
    tone: {
      name: 'professional',
      maxExclamations: 1,
      maxEmoji: 0,
      allowShouting: false,
      bannedPhrases: [...SPAM_PHRASES, 'lol', 'lmao', 'omg', 'wtf', 'bro', 'gonna', 'wanna'],
    },
  },
  discord: {
    label: 'Discord channel post',
    maxLength: 2000, // Discord's hard limit for message content
    minHashtags: 0,
    maxHashtags: 3,
    tone: {
      name: 'friendly',
      maxExclamations: 3,
      maxEmoji: 5,
      allowShouting: false,
      bannedPhrases: [...SPAM_PHRASES, 'wtf', '@everyone', '@here'],
    },
  },
  telegram: {
    label: 'Telegram channel post',
    maxLength: 4096,
    minHashtags: 0,
    maxHashtags: 3,
    tone: {
      name: 'friendly',
      maxExclamations: 3,
      maxEmoji: 5,
      allowShouting: false,
      bannedPhrases: [...SPAM_PHRASES, 'wtf'],
    },
  },
};

function getProfile(platform) {
  return profiles[platform] || null;
}

module.exports = { profiles, getProfile };
