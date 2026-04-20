// ════════════════════════════════════════════════════════════════
//  In-memory market-data cache — Redis-ready interface
//
//  Used by MarketDataProvider as the second link in the fallback
//  chain (IndianAPI → CACHE → Yahoo → DB). Purely in-process today;
//  swap the implementation for ioredis later without changing any
//  call site — the Cache interface is the contract.
//
//  Key format:  `quote:${SYMBOL}`  (uppercase, exchange-stripped)
//  TTL:         10 minutes (provider-level, configurable per-set)
// ════════════════════════════════════════════════════════════════

export interface Cache {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  has(key: string): Promise<boolean>;
  del(key: string): Promise<void>;
  /** Returns the age of the cached value in ms, or null if absent/expired. */
  ageMs(key: string): Promise<number | null>;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;   // epoch ms
  storedAt: number;    // epoch ms
}

export const DEFAULT_TTL_SECONDS = 10 * 60;

class InMemoryCache implements Cache {
  private readonly store = new Map<string, CacheEntry<unknown>>();

  async get<T>(key: string): Promise<T | null> {
    const entry = this.store.get(key) as CacheEntry<T> | undefined;
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set<T>(key: string, value: T, ttlSeconds: number = DEFAULT_TTL_SECONDS): Promise<void> {
    const now = Date.now();
    this.store.set(key, {
      value,
      storedAt: now,
      expiresAt: now + ttlSeconds * 1000,
    });
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  async del(key: string): Promise<void> {
    this.store.delete(key);
  }

  async ageMs(key: string): Promise<number | null> {
    const entry = this.store.get(key);
    if (!entry || entry.expiresAt <= Date.now()) return null;
    return Date.now() - entry.storedAt;
  }
}

export const quoteCacheKey = (symbol: string) =>
  `quote:${symbol.trim().toUpperCase()}`;

export const historicalCacheKey = (symbol: string, range: string) =>
  `hist:${symbol.trim().toUpperCase()}:${range}`;

export const moversCacheKey = () => `movers:NIFTY500`;

export const corporateIntelCacheKey = (symbol: string) =>
  `corp:${symbol.trim().toUpperCase()}`;

// Singleton — the provider layer imports THIS instance, not the class.
// Swapping to Redis = replace this export with an ioredis-backed
// implementation; every consumer continues to work unchanged.
export const cache: Cache = new InMemoryCache();
