/**
 * Brake on password guessing (sign-in and change-password). In memory, per server process.
 *
 * Every attempt is reserved before the password is checked, so firing many requests at once doesn't get around the
 * limit. Two kinds of keys are used together:
 * - per account (email / user): after a few failures each further failure locks that account for twice as long
 *   (1 min, 2, 4 … up to 30 min). Slows guessing one password from many IPs, without locking anyone out for long.
 * - per IP: many failures across any accounts lock that IP for 15 minutes (password spraying).
 *   Behind a reverse proxy, set TRUST_PROXY=true, or every user shares the proxy's IP.
 */
interface Entry {
  failures: number;
  /** Attempts whose password check hasn't finished yet. */
  pending: number;
  lockedUntil: number;
  lastFailure: number;
}

export interface ThrottleOptions {
  /** Failures allowed before locking. */
  free: number;
  /** First lock; doubles with each further failure. */
  baseLockMs: number;
  maxLockMs: number;
  /** A key with no failure for this long starts over. */
  forgetMs: number;
}

const MAX_ENTRIES = 100_000;

export class Throttle {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly opts: ThrottleOptions) {
    setInterval(() => this.sweep(), 5 * 60_000).unref();
  }

  /** 0: go ahead (one attempt is reserved; call succeeded() or failed()). Otherwise: milliseconds to wait. */
  begin(key: string, now = Date.now()): number {
    let e = this.entries.get(key);
    if (e && e.pending === 0 && e.lockedUntil <= now && now - e.lastFailure > this.opts.forgetMs) {
      this.entries.delete(key);
      e = undefined;
    }
    if (!e) {
      if (this.entries.size >= MAX_ENTRIES) this.sweep(now);
      e = { failures: 0, pending: 0, lockedUntil: 0, lastFailure: 0 };
      this.entries.set(key, e);
    }
    if (e.lockedUntil > now) return e.lockedUntil - now;
    // At the limit, only one attempt at a time: the others wait for its result.
    if (e.failures + e.pending >= this.opts.free && e.pending > 0) return 1000;
    e.pending++;
    return 0;
  }

  /** Right password: the key starts over. */
  succeeded(key: string, reset = true): void {
    const e = this.entries.get(key);
    if (!e) return;
    e.pending = Math.max(0, e.pending - 1);
    if (reset && e.pending === 0) this.entries.delete(key);
  }

  /** Wrong password. Returns true when this failure started a lock. */
  failed(key: string, now = Date.now()): boolean {
    const e = this.entries.get(key) ?? { failures: 0, pending: 1, lockedUntil: 0, lastFailure: 0 };
    this.entries.set(key, e);
    e.pending = Math.max(0, e.pending - 1);
    e.failures++;
    e.lastFailure = now;
    if (e.failures < this.opts.free) return false;
    const steps = Math.min(e.failures - this.opts.free, 20);
    e.lockedUntil = now + Math.min(this.opts.maxLockMs, this.opts.baseLockMs * 2 ** steps);
    return true;
  }

  /** The attempt ended without a password check (e.g. an error): give the reservation back. */
  release(key: string): void {
    const e = this.entries.get(key);
    if (e) e.pending = Math.max(0, e.pending - 1);
  }

  private sweep(now = Date.now()): void {
    for (const [k, e] of this.entries) {
      if (e.pending === 0 && e.lockedUntil <= now && now - e.lastFailure > this.opts.forgetMs) this.entries.delete(k);
    }
  }
}

/** Per account (sign-in email, or the user changing their password). */
export const accountThrottle = new Throttle({ free: 5, baseLockMs: 60_000, maxLockMs: 30 * 60_000, forgetMs: 60 * 60_000 });
/** Per IP, across all accounts. */
export const ipThrottle = new Throttle({ free: 30, baseLockMs: 15 * 60_000, maxLockMs: 15 * 60_000, forgetMs: 15 * 60_000 });

/** "1 minute" / "12 minutes". */
export function waitText(ms: number): string {
  const min = Math.max(1, Math.ceil(ms / 60_000));
  return min === 1 ? '1 minute' : `${min} minutes`;
}
