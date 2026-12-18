const { EmbedBuilder } = require('discord.js');

const DEFAULTS = {
  threshold: 5,        // uncached deletes allowed individually within windowMs
  windowMs: 30000,     // sliding window for counting uncached deletes
  quietMs: 15000,      // flush the summary after this long with no new uncached deletes
  maxBurstMs: 120000   // during a long purge, still flush a summary at least this often
};

/**
 * Throttles "Message not cached" delete-log entries. When a burst of
 * uncached deletions happens (e.g. Discord purging a deleted account's
 * history), individual entries are suppressed past a threshold and rolled
 * up into a single summary message instead.
 */
class UncachedDeleteThrottle {
  /**
   * @param {object} opts
   * @param {(summary: object) => Promise<void>|void} opts.onFlush called with the burst summary
   * @param {number} [opts.threshold]
   * @param {number} [opts.windowMs]
   * @param {number} [opts.quietMs]
   * @param {number} [opts.maxBurstMs]
   * @param {() => number} [opts.now]
   */
  constructor(opts = {}) {
    this.onFlush = opts.onFlush;
    this.threshold = opts.threshold ?? DEFAULTS.threshold;
    this.windowMs = opts.windowMs ?? DEFAULTS.windowMs;
    this.quietMs = opts.quietMs ?? DEFAULTS.quietMs;
    this.maxBurstMs = opts.maxBurstMs ?? DEFAULTS.maxBurstMs;
    this.now = opts.now ?? Date.now;

    this.recent = [];
    this.burst = null;
    this.quietTimer = null;
  }

  /**
   * Record an uncached delete.
   * @returns {boolean} true if the caller should log it individually,
   *                    false if it has been absorbed into a summary.
   */
  record({ channelId, authorId } = {}) {
    const now = this.now();
    this.recent = this.recent.filter((t) => now - t < this.windowMs);
    this.recent.push(now);

    if (!this.burst && this.recent.length <= this.threshold) {
      return true;
    }

    if (!this.burst) {
      this.burst = { count: 0, startedAt: now, lastAt: now, channels: new Map(), authors: new Map() };
    }
    const b = this.burst;
    b.count++;
    b.lastAt = now;
    const ch = channelId ?? 'unknown';
    b.channels.set(ch, (b.channels.get(ch) || 0) + 1);
    if (authorId) b.authors.set(authorId, (b.authors.get(authorId) || 0) + 1);

    this._scheduleFlush(now - b.startedAt >= this.maxBurstMs);
    return false;
  }

  _scheduleFlush(immediate) {
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = null;
    if (immediate) {
      this.flush();
      return;
    }
    this.quietTimer = setTimeout(() => this.flush(), this.quietMs);
    if (typeof this.quietTimer.unref === 'function') this.quietTimer.unref();
  }

  /** Send the pending summary (if any) and reset burst state. */
  async flush() {
    if (this.quietTimer) clearTimeout(this.quietTimer);
    this.quietTimer = null;
    const b = this.burst;
    this.burst = null;
    if (!b || b.count === 0 || !this.onFlush) return;
    await this.onFlush({
      count: b.count,
      startedAt: b.startedAt,
      endedAt: b.lastAt,
      channels: [...b.channels.entries()].sort((x, y) => y[1] - x[1]),
      authors: [...b.authors.entries()].sort((x, y) => y[1] - x[1])
    });
  }
}

function formatTop(entries, fmt, limit = 10) {
  const lines = entries.slice(0, limit).map(([id, n]) => `${fmt(id)} — ${n}`);
  if (entries.length > limit) lines.push(`…and ${entries.length - limit} more`);
  let value = lines.join('\n') || 'None';
  if (value.length > 1024) value = value.substring(0, 1021) + '...';
  return value;
}

/** Build the summary embed for a flushed burst. */
function buildSummaryEmbed(summary, iconURL) {
  const start = Math.floor(summary.startedAt / 1000);
  const end = Math.floor(summary.endedAt / 1000);
  const embed = new EmbedBuilder()
    .setColor(0xff0000)
    .setTitle('Multiple Uncached Messages Deleted')
    .setDescription(
      `**${summary.count}** additional uncached message${summary.count === 1 ? ' was' : 's were'} deleted ` +
      `between <t:${start}:T> and <t:${end}:T>. Individual logs were suppressed to avoid spam.\n` +
      'This usually means Discord purged the history of a deleted account.'
    )
    .addFields({
      name: 'Channels',
      value: formatTop(summary.channels, (id) => (id === 'unknown' ? 'Unknown Channel' : `<#${id}>`))
    })
    .setFooter({ text: `© ${new Date().getFullYear()} x2110311x`, iconURL: iconURL || undefined });

  if (summary.authors.length > 0) {
    embed.addFields({ name: 'Users', value: formatTop(summary.authors, (id) => `<@${id}> - ${id}`) });
  }
  return embed;
}

module.exports = { UncachedDeleteThrottle, buildSummaryEmbed, DEFAULTS };
