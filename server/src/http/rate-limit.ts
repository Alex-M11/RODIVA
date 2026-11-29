// Обмеження частоти запитів (ТЗ §15.1 API abuse, §15.2 brute force). Ковзне вікно в пам'яті:
// для одного екземпляра сервера достатньо; для кількох — винести в Redis (див. docs/SECURITY.md).
interface Bucket {
  hits: number[];
}

export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private lastSweep = Date.now();

  constructor(private limit: number, private windowMs: number) {}

  /** true — дозволено; false — перевищено. */
  hit(key: string, now = Date.now()): boolean {
    this.sweep(now);
    const b = this.buckets.get(key) ?? { hits: [] };
    b.hits = b.hits.filter((t) => now - t < this.windowMs);
    if (b.hits.length >= this.limit) {
      this.buckets.set(key, b);
      return false;
    }
    b.hits.push(now);
    this.buckets.set(key, b);
    return true;
  }

  retryAfterSec(key: string, now = Date.now()): number {
    const b = this.buckets.get(key);
    if (!b || !b.hits.length) return 0;
    const oldest = Math.min(...b.hits);
    return Math.max(1, Math.ceil((this.windowMs - (now - oldest)) / 1000));
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  clear(): void {
    this.buckets.clear();
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60000) return;
    this.lastSweep = now;
    for (const [k, b] of this.buckets) {
      if (!b.hits.some((t) => now - t < this.windowMs)) this.buckets.delete(k);
    }
  }
}

export const limiters = {
  loginAccount: new RateLimiter(5, 60_000),
  loginIp: new RateLimiter(30, 60_000),
  register: new RateLimiter(10, 3_600_000),
  api: new RateLimiter(600, 60_000),
  upload: new RateLimiter(60, 60_000),
  ai: new RateLimiter(20, 60_000),
  mfa: new RateLimiter(6, 60_000),
  // листи: один email — не більше 3 листів відновлення на годину (захист від «бомбардування» поштової скриньки);
  // адміністраторам — не більше 20 листів про запити на доступ на годину (решта — лише в RODIVA)
  resetMail: new RateLimiter(3, 3_600_000),
  accessMail: new RateLimiter(20, 3_600_000)
};

// ── тимчасове блокування акаунта після невдалих входів (політика — modules/settings/policy.ts) ─────────
// Рахуються й невідомі email — інакше блокування підказувало б, який акаунт існує.
const failures = new Map<string, { at: number[]; until: number }>();

/** Скільки секунд акаунт ще заблоковано (0 — не заблоковано). */
export function lockedFor(email: string, now = Date.now()): number {
  const f = failures.get(email);
  return f && f.until > now ? Math.ceil((f.until - now) / 1000) : 0;
}

/** Невдала спроба входу; true — акаунт щойно заблоковано. attempts = 0 — не блокувати. */
export function registerFailure(email: string, attempts: number, minutes: number, now = Date.now()): boolean {
  if (!attempts) return false;
  const window = minutes * 60_000;
  const f = failures.get(email) ?? { at: [], until: 0 };
  f.at = f.at.filter((t) => now - t < window);
  f.at.push(now);
  let locked = false;
  if (f.at.length >= attempts) {
    f.until = now + window;
    f.at = [];
    locked = true;
  }
  failures.set(email, f);
  if (failures.size > 10_000) for (const [k, v] of failures) if (v.until < now && !v.at.some((t) => now - t < window)) failures.delete(k);
  return locked;
}

export function clearFailures(email: string): void {
  failures.delete(email);
}

export function resetAllLimiters(): void {
  for (const l of Object.values(limiters)) l.clear();
  failures.clear();
}
