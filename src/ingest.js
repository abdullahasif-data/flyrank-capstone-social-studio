'use strict';
// Post ingestion: pasted Markdown or a URL. The result is stored once and becomes the
// single source of truth; the generator only ever reads the stored row.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decode = (s) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([a-z0-9#]+);/gi, (m, n) => (ENTITIES[n.toLowerCase()] ?? m));

function htmlToMarkdown(html) {
  const pick = (tag) => {
    const m = html.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
    return m ? m[1] : null;
  };
  const titleTag = pick('title');
  const h1 = pick('h1');
  let body = pick('article') || pick('main') || pick('body') || html;
  body = body
    .replace(/<(script|style|nav|header|footer|aside|noscript|svg|form)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, l, t) => `\n\n${'#'.repeat(Number(l))} ${t}\n\n`)
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|ul|ol|blockquote)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  body = decode(body).split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
  const clean = (s) => (s ? decode(s.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim() : '');
  return { title: clean(h1) || clean(titleTag), markdown: body };
}

async function fetchUrl(url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw httpError(400, 'url is not a valid URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw httpError(400, 'url must be http or https');
  let res;
  try {
    res = await fetch(parsed, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'social-media-studio/1.0' } });
  } catch (e) {
    throw httpError(502, `Could not fetch URL: ${e.message}`);
  }
  if (!res.ok) throw httpError(502, `Fetching URL returned HTTP ${res.status}`);
  const text = await res.text();
  const type = res.headers.get('content-type') || '';
  if (type.includes('html')) return htmlToMarkdown(text);
  return { title: '', markdown: text.trim() };
}

function titleFromMarkdown(md) {
  const m = md.match(/^#\s+(.+)$/m);
  return m ? m[1].trim() : md.split('\n').find((l) => l.trim())?.trim().slice(0, 120) || 'Untitled';
}

/** Turn a request body into { title, source_url, body_markdown }. */
async function normalizeInput({ url, markdown, title } = {}) {
  if (markdown && typeof markdown === 'string' && markdown.trim()) {
    return { title: (title || titleFromMarkdown(markdown)).trim(), source_url: url || null, body_markdown: markdown.trim() };
  }
  if (url) {
    const got = await fetchUrl(url);
    if (!got.markdown || got.markdown.length < 20) throw httpError(422, 'The URL did not contain readable post text');
    return { title: (title || got.title || titleFromMarkdown(got.markdown)).trim(), source_url: url, body_markdown: got.markdown };
  }
  throw httpError(400, 'Provide either "markdown" (pasted post) or "url"');
}

function httpError(status, message, extra) {
  const e = new Error(message);
  e.status = status;
  Object.assign(e, extra);
  return e;
}

module.exports = { normalizeInput, htmlToMarkdown, httpError };
