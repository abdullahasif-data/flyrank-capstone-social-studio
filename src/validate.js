'use strict';
const { getProfile } = require('./profiles');

const HASHTAG_RE = /(^|\s)#[\p{L}\p{N}_]+/gu;
const EMOJI_RE = /\p{Extended_Pictographic}/gu;
const SHOUT_RE = /\b[A-Z]{5,}\b/g;

const length = (text) => [...text].length; // count code points, not UTF-16 units
const hashtags = (text) => (text.match(HASHTAG_RE) || []).map((h) => h.trim());

/**
 * Validate a variant text against its platform's constraint profile.
 * Returns { ok, violations: [{ rule, message }] }. Every violation names the broken rule.
 */
function validateVariant(platform, text) {
  const profile = getProfile(platform);
  if (!profile) {
    return { ok: false, violations: [{ rule: 'platform.unknown', message: `Unknown platform "${platform}"` }] };
  }
  const v = [];
  const add = (rule, message) => v.push({ rule: `${platform}.${rule}`, message });

  if (typeof text !== 'string' || text.trim() === '') {
    add('not_empty', 'Variant text must not be empty');
    return { ok: false, violations: v };
  }

  const len = length(text);
  if (len > profile.maxLength) add('max_length', `Text is ${len} characters; the maximum is ${profile.maxLength}`);
  if (profile.minLength && len < profile.minLength) add('min_length', `Text is ${len} characters; the minimum is ${profile.minLength}`);

  const tags = hashtags(text);
  if (tags.length > profile.maxHashtags) add('max_hashtags', `Text has ${tags.length} hashtags; the maximum is ${profile.maxHashtags}`);
  if (tags.length < profile.minHashtags) add('min_hashtags', `Text has ${tags.length} hashtags; the minimum is ${profile.minHashtags}`);

  const t = profile.tone;
  const excl = (text.match(/!/g) || []).length;
  if (excl > t.maxExclamations) add('tone.max_exclamations', `Tone "${t.name}" allows at most ${t.maxExclamations} "!"; found ${excl}`);

  const emoji = (text.match(EMOJI_RE) || []).length;
  if (emoji > t.maxEmoji) add('tone.max_emoji', `Tone "${t.name}" allows at most ${t.maxEmoji} emoji; found ${emoji}`);

  if (!t.allowShouting) {
    const shouts = text.replace(HASHTAG_RE, ' ').match(SHOUT_RE) || [];
    if (shouts.length) add('tone.no_shouting', `Tone "${t.name}" forbids ALL-CAPS words: ${shouts.slice(0, 3).join(', ')}`);
  }

  const lower = text.toLowerCase();
  const banned = t.bannedPhrases.filter((p) => new RegExp(`(^|[^a-z])${p.replace(/[.*+?^${}()|[\]\\%]/g, '\\$&')}([^a-z]|$)`).test(lower));
  if (banned.length) add('tone.banned_phrase', `Tone "${t.name}" forbids: ${banned.map((b) => `"${b}"`).join(', ')}`);

  return { ok: v.length === 0, violations: v };
}

module.exports = { validateVariant, hashtags, length };
