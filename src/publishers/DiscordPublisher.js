'use strict';
const { SocialPublisher, PublishError } = require('./SocialPublisher');

/** Real adapter: a Discord webhook on a server you own. One POST publishes a message. */
class DiscordPublisher extends SocialPublisher {
  constructor({ webhookUrl, timeoutMs }) {
    super('discord');
    this.webhookUrl = webhookUrl;
    this.timeoutMs = timeoutMs;
    this.guildId = null;
  }

  // A webhook cannot search past messages by our key, so it cannot confirm delivery after a crash.
  get supportsLookup() { return false; }

  async publish({ text }) {
    if (!this.webhookUrl) throw new PublishError('DISCORD_WEBHOOK_URL must be set in .env', { definite: true });
    let res;
    try {
      // ?wait=true makes Discord return the created message (we need its id for the link).
      res = await fetch(`${this.webhookUrl}?wait=true`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // Timeout / connection reset: the message may or may not have been sent.
      throw new PublishError(`Discord request failed: ${e.message}`, { definite: false });
    }
    let body;
    try { body = await res.json(); } catch { body = null; }
    if (!res.ok || !body?.id) {
      const desc = body?.message ? `${body.message}${body.code ? ` (code ${body.code})` : ''}` : `HTTP ${res.status}`;
      // Discord answered with an error: not sent. 5xx is ambiguous.
      throw new PublishError(`Discord error: ${desc}`, { definite: res.status < 500 });
    }
    return { externalId: String(body.id), url: await this.linkFor(body) };
  }

  async linkFor(msg) {
    if (!this.guildId) {
      // The webhook object knows its server (guild) id; needed to build a jump link.
      try {
        const r = await fetch(this.webhookUrl, { signal: AbortSignal.timeout(this.timeoutMs) });
        if (r.ok) this.guildId = (await r.json()).guild_id || null;
      } catch { /* the link is a convenience; the post already succeeded */ }
    }
    return this.guildId
      ? `https://discord.com/channels/${this.guildId}/${msg.channel_id}/${msg.id}`
      : `discord://message/${msg.channel_id}/${msg.id}`;
  }
}

module.exports = { DiscordPublisher };
