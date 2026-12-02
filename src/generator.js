'use strict';
// Template-based variant generator (no AI needed). It reads ONLY the stored post row.
const { getProfile } = require('./profiles');
const { length } = require('./validate');

const STOP = new Set(('the a an and or but if then of to in on for with without at by from as is are was were be been ' +
  'this that these those it its into your you we our they their them can will just not no yes more most less very ' +
  'about over under than also how what when where which who why have has had do does did so such each every one two ' +
  'there here some any all out up down only own same too should would could may might must new use used using get ' +
  'make made like time way post blog read').split(' '));

/** Markdown -> plain text without syntax. */
function plain(md) {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+.*$/gm, ' ')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sentences(text) {
  return (text.match(/[^.!?]+[.!?]+(\s|$)|[^.!?]+$/g) || []).map((s) => s.trim()).filter((s) => s.length > 20);
}

function keywords(text, n) {
  const counts = new Map();
  for (const w of text.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) || []) {
    if (!STOP.has(w)) counts.set(w, (counts.get(w) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n).map(([w]) => w);
}

const tag = (w) => `#${w.charAt(0).toUpperCase()}${w.slice(1)}`;

/** Make text fit the platform's tone so the generator does not produce a blocked variant. */
function toneClean(text, profile) {
  let out = text;
  for (const p of profile.tone.bannedPhrases) {
    out = out.replace(new RegExp(`\\b${p.replace(/[.*+?^${}()|[\]\\%]/g, '\\$&')}\\b`, 'gi'), '').replace(/ {2,}/g, ' ');
  }
  out = out.replace(/\b[A-Z]{5,}\b/g, (w) => w.charAt(0) + w.slice(1).toLowerCase());
  let seen = 0;
  out = out.replace(/!/g, () => (++seen > profile.tone.maxExclamations ? '.' : '!'));
  if (profile.tone.maxEmoji === 0) out = out.replace(/\p{Extended_Pictographic}/gu, '');
  return out;
}

/** Cut `text` on a word boundary so that it is at most `max` code points (adds an ellipsis). */
function fit(text, max) {
  if (length(text) <= max) return text;
  const cut = [...text].slice(0, Math.max(0, max - 1)).join('');
  const i = cut.lastIndexOf(' ');
  return `${(i > max * 0.5 ? cut.slice(0, i) : cut).replace(/[\s,.;:]+$/, '')}…`;
}

const templates = {
  x(post, ctx) {
    const tags = ctx.keywords.slice(0, 2).map(tag).join(' ');
    const link = post.source_url ? `\n${post.source_url}` : '';
    const reserve = length(tags) + length(link) + 2;
    const core = fit(`${post.title}: ${ctx.sentences[0] || ctx.plain}`, 280 - reserve);
    return `${core}${link}\n\n${tags}`;
  },
  linkedin(post, ctx) {
    const tags = ctx.keywords.slice(0, 4).map(tag).join(' ');
    const intro = ctx.sentences.slice(0, 3).join(' ');
    const takeaways = ctx.sentences.slice(3, 6).map((s) => `• ${fit(s, 220)}`).join('\n');
    const link = post.source_url ? `\n\nRead the full article: ${post.source_url}` : '';
    let body = `${post.title}\n\n${fit(intro, 1500)}`;
    if (takeaways) body += `\n\nKey takeaways:\n${takeaways}`;
    body += `${link}\n\nWhat is your experience with this? Share it in the comments.`;
    return `${fit(body, 3000 - length(tags) - 2)}\n\n${tags}`;
  },
  discord(post, ctx) {
    const tags = ctx.keywords.slice(0, 3).map(tag).join(' ');
    const summary = fit(ctx.sentences.slice(0, 3).join(' ') || ctx.plain, 1200);
    const link = post.source_url ? `

Read more: <${post.source_url}>` : '';
    return `**${post.title}**

${summary}${link}

${tags}`;
  },
  telegram(post, ctx) {
    const tags = ctx.keywords.slice(0, 2).map(tag).join(' ');
    const summary = fit(ctx.sentences.slice(0, 2).join(' ') || ctx.plain, 900);
    const link = post.source_url ? `\n\nRead more: ${post.source_url}` : '';
    return `📝 ${post.title}\n\n${summary}${link}\n\n${tags}`;
  },
};

/** Generate a candidate text for one platform from a stored post row. */
function generateText(post, platform) {
  const profile = getProfile(platform);
  const tpl = templates[platform];
  if (!profile || !tpl) throw new Error(`No template for platform "${platform}"`);
  const p = plain(post.body_markdown);
  const ctx = { plain: p, sentences: sentences(p), keywords: keywords(`${post.title} ${p}`, 5) };
  const post2 = { ...post, title: toneClean(post.title, profile) };
  ctx.sentences = ctx.sentences.map((s) => toneClean(s, profile));
  return toneClean(tpl(post2, ctx), profile);
}

module.exports = { generateText, plain, keywords, sentences };
