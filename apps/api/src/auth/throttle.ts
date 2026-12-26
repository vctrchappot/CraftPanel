import { AppError } from "@craftpanel/shared";

const WINDOW_MS = 15 * 60_000;
const FREE_FAILURES = 10;
const MAX_WAITING = 5;
const MAX_ACCOUNTS = 10_000;

/**
 * Slows down guessing at one account, whatever number of addresses it comes from (the rate limit counts per address).
 * After a few failures, attempts at that account are answered one after another with a pause. The account is never
 * locked, so nobody can shut its owner out for good.
 */
export class LoginThrottle {
  private accounts = new Map<string, { failures: number; since: number; waiting: number; queue: Promise<unknown> }>();
  constructor(private pauseMs = 3000) {}

  async attempt<T>(account: string, check: () => Promise<T | null>): Promise<T | null> {
    const key = account.toLowerCase();
    const now = Date.now();
    let a = this.accounts.get(key);
    if (a && now - a.since > WINDOW_MS && a.waiting === 0) (this.accounts.delete(key), (a = undefined));
    if (a && a.failures >= FREE_FAILURES) {
      if (a.waiting >= MAX_WAITING) throw new AppError(429, "too_many_attempts", "Too many sign-in attempts for this account", "Wait a moment, then try again.");
      const entry = a;
      entry.waiting++;
      const turn = entry.queue.then(() => new Promise((resolve) => setTimeout(resolve, this.pauseMs).unref()));
      entry.queue = turn;
      await turn.finally(() => entry.waiting--);
    }
    const result = await check();
    if (result !== null) this.accounts.delete(key);
    else {
      const entry = this.accounts.get(key) ?? { failures: 0, since: now, waiting: 0, queue: Promise.resolve() };
      entry.failures++;
      this.accounts.delete(key);
      if (this.accounts.size >= MAX_ACCOUNTS) this.accounts.delete(this.accounts.keys().next().value!);
      this.accounts.set(key, entry);
    }
    return result;
  }
}

/** Second-factor codes are short, so wrong ones are counted per account and further tries refused for a while. */
export class CodeLimit {
  private accounts = new Map<string, { failures: number; since: number }>();

  check(userId: string) {
    const a = this.accounts.get(userId);
    if (a && Date.now() - a.since > WINDOW_MS) this.accounts.delete(userId);
    else if (a && a.failures >= 2 * FREE_FAILURES)
      throw new AppError(429, "too_many_attempts", "Too many wrong codes for this account", "Try again in 15 minutes. Someone who knows the password may be trying to sign in: change it if this wasn't you.");
  }
  failed(userId: string) {
    const a = this.accounts.get(userId) ?? { failures: 0, since: Date.now() };
    a.failures++;
    this.accounts.set(userId, a);
  }
  passed(userId: string) {
    this.accounts.delete(userId);
  }
}
