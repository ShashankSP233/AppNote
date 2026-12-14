/**
 * Slows down password guessing: after a few wrong passwords in a short time,
 * a username (or the address it comes from) is refused for a while.
 *
 * Counts live in memory. AppNote runs as one process, so that is enough; a
 * restart simply forgets them. Old entries are dropped whenever the counter
 * is touched, so nothing needs a timer.
 */

export const LIMITS = {
  /** Wrong passwords allowed for one username within the window. */
  user: 5,
  /** Wrong passwords allowed from one address, across all usernames. */
  ip: 20,
  windowMs: 15 * 60 * 1000,
  lockMs: 15 * 60 * 1000,
};

export function createThrottle({ limits = LIMITS, now = () => Date.now() } = {}) {
  const entries = new Map();

  const prune = (time) => {
    for (const [key, entry] of entries) {
      if ((entry.lockedUntil || 0) <= time && time - entry.first > limits.windowMs) entries.delete(key);
    }
  };

  const keys = (username, ip) => [
    [`u:${String(username || '').trim().toLowerCase()}`, limits.user],
    [`ip:${ip || ''}`, limits.ip],
  ];

  return {
    /** Milliseconds this sign-in must wait, or 0 when it may go ahead. */
    blockedFor(username, ip) {
      const time = now();
      prune(time);
      return Math.max(0, ...keys(username, ip).map(([key]) => (entries.get(key)?.lockedUntil || 0) - time));
    },

    /** A wrong password: count it, and lock any key that reaches its limit. */
    fail(username, ip) {
      const time = now();
      prune(time);
      for (const [key, limit] of keys(username, ip)) {
        const entry = entries.get(key);
        const fresh = !entry || time - entry.first > limits.windowMs;
        const next = fresh ? { first: time, count: 1, lockedUntil: 0 } : { ...entry, count: entry.count + 1 };
        if (next.count >= limit) next.lockedUntil = time + limits.lockMs;
        entries.set(key, next);
      }
    },

    /** A correct password clears that username's count. */
    succeed(username) {
      entries.delete(keys(username, '')[0][0]);
    },

    size: () => entries.size,
  };
}

export const loginThrottle = createThrottle();
