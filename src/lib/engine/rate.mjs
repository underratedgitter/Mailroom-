/** @typedef {import('../core.mjs').RateLimits} RateLimits */
/** @typedef {import('../core.mjs').RateHistoryEntry} RateHistoryEntry */
/** @typedef {import('../core.mjs').RateSample} RateSample */

// ── Rate ceiling ─────────────────────────────────────────────────────
// Rolling hourly and daily windows, rebuilt from the send log so restarts
// cannot reset them.
export const HOUR_MS = 3600000;
export const DAY_MS = 24 * HOUR_MS;

/**
 * MAX_PER_HOUR (default 500, 0 = off), MAX_PER_DOMAIN_PER_HOUR (default off), and MAX_PER_DAY (default off).
 * @param {Record<string, string | undefined>} [env]
 * @returns {RateLimits}
 */
export function rateLimitsFromEnv(env = process.env) {
  /**
   * @param {string} name
   * @param {number} fallback
   * @returns {number}
   */
  const read = (name, fallback) => {
    const text = env[name];
    if (text === undefined || text === '') return fallback;
    if (!/^\d+$/.test(text)) throw new Error(`${name} must be a whole number of messages (0 turns it off), got "${text}"`);
    return Number(text);
  };
  const limits = /** @type {RateLimits} */ ({
    perHour: read('MAX_PER_HOUR', 500),
    perDomainPerHour: read('MAX_PER_DOMAIN_PER_HOUR', 0),
  });
  if (env.MAX_PER_DAY !== undefined && env.MAX_PER_DAY !== '') {
    limits.perDay = read('MAX_PER_DAY', 0);
  }
  return limits;
}

/**
 * `check(domain)` says how long to wait before the next send is within the
 * ceilings (`scope` is `'hour'`, `'day'`, or the throttled domain); `record` notes a send.
 * `history` is `[{ at, domain }]`, oldest first.
 * @param {{ perHour?: number, perDomainPerHour?: number, perDay?: number, history?: RateHistoryEntry[], now?: () => number }} options
 * @returns {{ check: (domain: string) => { waitMs: number, scope: string | null }, record: (domain: string) => void }}
 */
export function createRateLimiter({ perHour = 0, perDomainPerHour = 0, perDay = 0, history = [], now = Date.now }) {
  /** @type {RateSample[]} */
  const daySends = history.map(({ at, domain }) => ({ at: typeof at === 'number' ? at : Date.parse(at), domain }));
  /** @type {RateSample[]} */
  const hourSends = [];
  /** @type {Map<string, number>} */
  const domainCounts = new Map();
  const initialCutoff = now() - HOUR_MS;
  for (const sample of daySends) {
    if (sample.at > initialCutoff) {
      hourSends.push(sample);
      domainCounts.set(sample.domain, (domainCounts.get(sample.domain) || 0) + 1);
    }
  }

  /** @param {number} at @param {number} windowMs */
  const waitUntil = (at, windowMs) => at + windowMs;

  return {
    check(domain) {
      const t = now();
      while (daySends.length && daySends[0].at <= t - DAY_MS) daySends.shift();
      while (hourSends.length && hourSends[0].at <= t - HOUR_MS) {
        const dropped = hourSends.shift();
        if (dropped) {
          const left = (domainCounts.get(dropped.domain) || 1) - 1;
          if (left > 0) domainCounts.set(dropped.domain, left);
          else domainCounts.delete(dropped.domain);
        }
      }

      const globalHour = perHour && hourSends.length >= perHour ? waitUntil(hourSends[hourSends.length - perHour].at, HOUR_MS) : 0;
      const globalDay = perDay && daySends.length >= perDay ? waitUntil(daySends[daySends.length - perDay].at, DAY_MS) : 0;
      let domainHour = 0;
      if (perDomainPerHour && (domainCounts.get(domain) || 0) >= perDomainPerHour) {
        const domainSamples = hourSends.filter((s) => s.domain === domain);
        if (domainSamples.length >= perDomainPerHour) {
          domainHour = waitUntil(domainSamples[domainSamples.length - perDomainPerHour].at, HOUR_MS);
        }
      }

      const target = Math.max(globalHour, globalDay, domainHour);
      if (!target) return { waitMs: 0, scope: null };
      if (target === globalDay) return { waitMs: target - t, scope: 'day' };
      if (target === globalHour) return { waitMs: target - t, scope: 'hour' };
      return { waitMs: target - t, scope: domain };
    },
    record(domain) {
      const sample = { at: now(), domain };
      daySends.push(sample);
      hourSends.push(sample);
      domainCounts.set(domain, (domainCounts.get(domain) || 0) + 1);
    },
  };
}

/**
 * Token bucket for the gap between messages: a small list goes out at the
 * chosen delay, a long one settles just under the hourly ceiling instead of
 * racing to it and then stalling. The burst (a tenth of the ceiling, at least
 * 10) and the refill (the rest) add up to at most `perHour` in an hour; a
 * ceiling of 10 or less is left to the rate limiter.
 * Gaps vary by up to a quarter so that messages do not leave in lockstep.
 * @param {{ perHour?: number, delayMs: number, sentLastHour?: number, now?: () => number, random?: () => number }} options
 * @returns {{ gap: () => number }} `gap` spends one message and returns the wait before the next
 */
export function createPacer({ perHour = 0, delayMs, sentLastHour = 0, now = Date.now, random = Math.random }) {
  const burst = Math.max(10, Math.floor(perHour / 10));
  const msPerToken = perHour > burst ? HOUR_MS / (perHour - burst) : 0;
  let tokens = Math.max(0, burst - sentLastHour);
  let refilledAt = now();
  /** @param {number} ms */
  const jitter = (ms) => ms * (0.75 + random() / 2);

  return {
    gap() {
      if (!msPerToken) return jitter(delayMs);
      const t = now();
      tokens = Math.min(burst, tokens + (t - refilledAt) / msPerToken) - 1;
      refilledAt = t;
      // The next message needs one whole token.
      const untilToken = tokens < 1 ? (1 - tokens) * msPerToken : 0;
      return Math.max(jitter(delayMs), untilToken);
    },
  };
}
