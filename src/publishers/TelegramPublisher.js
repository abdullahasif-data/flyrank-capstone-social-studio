'use strict';
const { SocialPublisher, PublishError } = require('./SocialPublisher');

/** Real adapter: Telegram Bot API sendMessage to a channel/group you own. */
class TelegramPublisher extends SocialPublisher {
  constructor({ token, chatId, apiBase, timeoutMs }) {
    super('telegram');
    this.token = token;
    this.chatId = chatId;
    this.apiBase = apiBase;
    this.timeoutMs = timeoutMs;
  }

  // The Bot API cannot read a channel's history, so we cannot ask "was this key posted?".
  get supportsLookup() { return false; }

  async publish({ text }) {
    if (!this.token || !this.chatId) {
      throw new PublishError('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set in .env', { definite: true });
    }
    let res;
    try {
      res = await fetch(`${this.apiBase}/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // Timeout / connection reset: the message may or may not have been sent.
      throw new PublishError(`Telegram request failed: ${e.message}`, { definite: false });
    }
    let body;
    try { body = await res.json(); } catch { body = null; }
    if (!res.ok || !body || !body.ok) {
      const desc = body?.description || `HTTP ${res.status}`;
      // Telegram answered with an error: the message was not sent. 5xx is ambiguous.
      throw new PublishError(`Telegram error: ${desc}`, { definite: res.status < 500 });
    }
    const msg = body.result;
    return { externalId: String(msg.message_id), url: this.linkFor(msg) };
  }

  linkFor(msg) {
    const username = msg.chat?.username || (String(this.chatId).startsWith('@') ? String(this.chatId).slice(1) : null);
    if (username) return `https://t.me/${username}/${msg.message_id}`;
    const id = String(msg.chat?.id ?? this.chatId);
    if (id.startsWith('-100')) return `https://t.me/c/${id.slice(4)}/${msg.message_id}`;
    return `tg://chat?id=${id}&message_id=${msg.message_id}`;
  }
}

module.exports = { TelegramPublisher };
