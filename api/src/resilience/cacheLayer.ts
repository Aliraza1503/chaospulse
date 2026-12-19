export type CacheStatus =
  | 'HIT'
  | 'STALE-HIT'
  | 'STALE-FALLBACK'
  | 'MISS'
  | 'COALESCED'
  | 'BYPASS';

export interface CacheLayerConfig {
  enabled: boolean;
  maxEntries: number;
  ttlMs: number;
  staleWhileRevalidateMs: number;
  maxStaleAgeMs: number;
  allowStaleOnOpen: boolean;
  varyHeaders: string[];
}

export interface CacheEntryPayload {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer;
}

interface StoredEntry {
  key: string;
  payload: CacheEntryPayload;
  createdAtMs: number;
  expiresAtMs: number;
  swrUntilMs: number;
  staleUntilMs: number;
}

class LruNode {
  prev: LruNode | null = null;
  next: LruNode | null = null;
  constructor(public entry: StoredEntry) {}
}

export interface CacheStatsSnapshot {
  size: number;
  maxEntries: number;
  hits: number;
  staleHits: number;
  staleFallbacks: number;
  misses: number;
  coalesced: number;
  evictions: number;
  sets: number;
  bypasses: number;
  hitRate: number;
}

export const DEFAULT_CACHE_LAYER_CONFIG: CacheLayerConfig = {
  enabled: false,
  maxEntries: 500,
  ttlMs: 5_000,
  staleWhileRevalidateMs: 10_000,
  maxStaleAgeMs: 60_000,
  allowStaleOnOpen: true,
  varyHeaders: []
};

export function buildCacheKey(params: {
  method: string;
  path: string;
  query?: Record<string, string | string[] | undefined> | URLSearchParams;
  headers?: Record<string, string | string[] | undefined>;
  varyHeaders?: string[];
}): string {
  const method = params.method.toUpperCase();
  const normPath = params.path.startsWith('/') ? params.path : `/${params.path}`;

  const queryPairs: Array<[string, string]> = [];
  if (params.query instanceof URLSearchParams) {
    for (const [k, v] of params.query.entries()) {
      queryPairs.push([k, v]);
    }
  } else if (params.query) {
    for (const [k, v] of Object.entries(params.query)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) queryPairs.push([k, item]);
      } else {
        queryPairs.push([k, v]);
      }
    }
  }
  queryPairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  const queryStr = queryPairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

  const varyParts: string[] = [];
  if (params.varyHeaders && params.varyHeaders.length > 0 && params.headers) {
    const sortedVary = [...params.varyHeaders].map((h) => h.toLowerCase()).sort();
    for (const name of sortedVary) {
      let val = '';
      for (const [hk, hv] of Object.entries(params.headers)) {
        if (hk.toLowerCase() === name) {
          val = Array.isArray(hv) ? hv.join(',') : (hv ?? '');
          break;
        }
      }
      varyParts.push(`${name}:${val}`);
    }
  }

  return `${method} ${normPath}${queryStr ? `?${queryStr}` : ''}${varyParts.length ? `|vary=${varyParts.join(';')}` : ''}`;
}

/**
 * O(1) Doubly-Linked-List + Map LRU cache with:
 * - TTL freshness + Stale-While-Revalidate (SWR) background refresh
 * - Single-flight promise coalescing to stop thundering herds on misses
 * - Circuit-breaker-aware stale-on-open fallback responses
 */
export class CacheLayer {
  private readonly cfg: CacheLayerConfig;
  private readonly nowFn: () => number;

  private readonly map = new Map<string, LruNode>();
  private head: LruNode | null = null; // most recently used
  private tail: LruNode | null = null; // least recently used

  private readonly inFlight = new Map<string, Promise<CacheEntryPayload>>();
  private readonly revalidating = new Set<string>();

  private hits = 0;
  private staleHits = 0;
  private staleFallbacks = 0;
  private misses = 0;
  private coalesced = 0;
  private evictions = 0;
  private sets = 0;
  private bypasses = 0;

  constructor(
    config: Partial<CacheLayerConfig> = {},
    nowFn: () => number = () => Date.now()
  ) {
    this.cfg = {
      ...DEFAULT_CACHE_LAYER_CONFIG,
      ...config
    };
    this.cfg.maxEntries = Math.max(1, Math.floor(this.cfg.maxEntries));
    this.cfg.ttlMs = Math.max(0, this.cfg.ttlMs);
    this.cfg.staleWhileRevalidateMs = Math.max(0, this.cfg.staleWhileRevalidateMs);
    this.cfg.maxStaleAgeMs = Math.max(this.cfg.staleWhileRevalidateMs, this.cfg.maxStaleAgeMs);
    this.nowFn = nowFn;
  }

  get config(): CacheLayerConfig {
    return this.cfg;
  }

  get size(): number {
    return this.map.size;
  }

  private moveToHead(node: LruNode): void {
    if (this.head === node) return;
    this.removeNode(node);
    this.insertAtHead(node);
  }

  private insertAtHead(node: LruNode): void {
    node.prev = null;
    node.next = this.head;
    if (this.head) {
      this.head.prev = node;
    }
    this.head = node;
    if (!this.tail) {
      this.tail = node;
    }
  }

  private removeNode(node: LruNode): void {
    if (node.prev) {
      node.prev.next = node.next;
    } else if (this.head === node) {
      this.head = node.next;
    }
    if (node.next) {
      node.next.prev = node.prev;
    } else if (this.tail === node) {
      this.tail = node.prev;
    }
    node.prev = null;
    node.next = null;
  }

  private evictIfNeeded(): void {
    while (this.map.size > this.cfg.maxEntries && this.tail) {
      const oldest = this.tail;
      this.removeNode(oldest);
      this.map.delete(oldest.entry.key);
      this.evictions += 1;
    }
  }

  set(key: string, payload: CacheEntryPayload): void {
    if (!this.cfg.enabled) return;
    const now = this.nowFn();
    const stored: StoredEntry = {
      key,
      payload: {
        statusCode: payload.statusCode,
        headers: { ...payload.headers },
        body: Buffer.from(payload.body)
      },
      createdAtMs: now,
      expiresAtMs: now + this.cfg.ttlMs,
      swrUntilMs: now + this.cfg.ttlMs + this.cfg.staleWhileRevalidateMs,
      staleUntilMs: now + this.cfg.ttlMs + this.cfg.maxStaleAgeMs
    };

    const existing = this.map.get(key);
    if (existing) {
      existing.entry = stored;
      this.moveToHead(existing);
    } else {
      const node = new LruNode(stored);
      this.map.set(key, node);
      this.insertAtHead(node);
      this.evictIfNeeded();
    }
    this.sets += 1;
  }

  lookup(
    key: string,
    opts?: { circuitOpen?: boolean }
  ): { status: 'HIT' | 'STALE-HIT' | 'STALE-FALLBACK' | 'MISS'; payload?: CacheEntryPayload; needsRevalidate: boolean } {
    if (!this.cfg.enabled) {
      return { status: 'MISS', needsRevalidate: false };
    }
    const node = this.map.get(key);
    if (!node) {
      return { status: 'MISS', needsRevalidate: false };
    }

    const now = this.nowFn();
    const entry = node.entry;

    // Fresh hit
    if (now < entry.expiresAtMs) {
      this.moveToHead(node);
      this.hits += 1;
      return { status: 'HIT', payload: entry.payload, needsRevalidate: false };
    }

    // Circuit breaker open stale fallback (allowed up to maxStaleAgeMs)
    if (opts?.circuitOpen && this.cfg.allowStaleOnOpen && now <= entry.staleUntilMs) {
      this.moveToHead(node);
      this.staleFallbacks += 1;
      return { status: 'STALE-FALLBACK', payload: entry.payload, needsRevalidate: false };
    }

    // Stale-while-revalidate window
    if (now <= entry.swrUntilMs) {
      this.moveToHead(node);
      this.staleHits += 1;
      return { status: 'STALE-HIT', payload: entry.payload, needsRevalidate: true };
    }

    // Fully expired and breaker is closed
    return { status: 'MISS', needsRevalidate: false };
  }

  getStaleFallback(key: string): CacheEntryPayload | null {
    if (!this.cfg.enabled || !this.cfg.allowStaleOnOpen) return null;
    const node = this.map.get(key);
    if (!node) return null;
    const now = this.nowFn();
    if (now <= node.entry.staleUntilMs) {
      this.moveToHead(node);
      this.staleFallbacks += 1;
      return node.entry.payload;
    }
    return null;
  }

  /**
   * Single-flight coalesced execution: concurrent misses for the same key share
   * a single upstream fetch promise.
   */
  async executeCoalesced(
    key: string,
    fetcher: () => Promise<CacheEntryPayload>,
    cacheIf?: (payload: CacheEntryPayload) => boolean
  ): Promise<{ payload: CacheEntryPayload; status: 'MISS' | 'COALESCED' }> {
    const existing = this.inFlight.get(key);
    if (existing) {
      this.coalesced += 1;
      const payload = await existing;
      return { payload, status: 'COALESCED' };
    }

    this.misses += 1;
    const promise = (async () => {
      try {
        const result = await fetcher();
        if (!cacheIf || cacheIf(result)) {
          this.set(key, result);
        }
        return result;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    const payload = await promise;
    return { payload, status: 'MISS' };
  }

  scheduleBackgroundRevalidate(
    key: string,
    fetcher: () => Promise<CacheEntryPayload>,
    cacheIf?: (payload: CacheEntryPayload) => boolean
  ): void {
    if (this.revalidating.has(key) || this.inFlight.has(key)) {
      return;
    }
    this.revalidating.add(key);
    void (async () => {
      try {
        const result = await fetcher();
        if (!cacheIf || cacheIf(result)) {
          this.set(key, result);
        }
      } catch {
        // Background refresh failure keeps existing stale entry until maxStaleAgeMs expires.
      } finally {
        this.revalidating.delete(key);
      }
    })();
  }

  recordBypass(): void {
    this.bypasses += 1;
  }

  getStats(): CacheStatsSnapshot {
    const totalServed = this.hits + this.staleHits + this.staleFallbacks + this.misses + this.coalesced;
    const effectiveHits = this.hits + this.staleHits + this.staleFallbacks;
    return {
      size: this.map.size,
      maxEntries: this.cfg.maxEntries,
      hits: this.hits,
      staleHits: this.staleHits,
      staleFallbacks: this.staleFallbacks,
      misses: this.misses,
      coalesced: this.coalesced,
      evictions: this.evictions,
      sets: this.sets,
      bypasses: this.bypasses,
      hitRate: totalServed > 0 ? Number((effectiveHits / totalServed).toFixed(4)) : 0
    };
  }

  clear(): void {
    this.map.clear();
    this.head = null;
    this.tail = null;
    this.inFlight.clear();
    this.revalidating.clear();
    this.hits = 0;
    this.staleHits = 0;
    this.staleFallbacks = 0;
    this.misses = 0;
    this.coalesced = 0;
    this.evictions = 0;
    this.sets = 0;
    this.bypasses = 0;
  }
}
