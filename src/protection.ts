export type DropPhase = "scheduled" | "lobby" | "live" | "paused";

export type ProtectionVerification = {
  alg: number;
  publicKey: string;
  items: Record<string, string>;
};

export type ProtectionItem = {
  drop: string;
  name: string;
  state: DropPhase;
  entryUrl: string;
  verification?: ProtectionVerification;
};

export type ProtectionFailureReason = "unreachable" | "unknown_tenant" | "unavailable";

export type ProtectionRead =
  | { found: true; items: Record<string, ProtectionItem> }
  | { found: false; reason: ProtectionFailureReason };

export function itemForDrop(
  items: Record<string, ProtectionItem>,
  dropId: string,
): ProtectionItem | undefined {
  for (const item of Object.values(items)) {
    if (item.drop === dropId) return item;
  }
  return undefined;
}

export type ProtectionSource = {
  shopperOrigin: string;
  slug: string;
  fetch?: typeof fetch;
};

export class ProtectionClient {
  readonly #source: ProtectionSource;

  constructor(source: ProtectionSource) {
    this.#source = source;
  }

  async pull(): Promise<ProtectionRead> {
    const request = this.#source.fetch ?? fetch;
    let response: Response;
    try {
      response = await request(
        `${this.#source.shopperOrigin}/partner/${encodeURIComponent(this.#source.slug)}/protection`,
      );
    } catch {
      return { found: false, reason: "unreachable" };
    }
    if (response.status === 404) return { found: false, reason: "unknown_tenant" };
    if (response.status !== 200) return { found: false, reason: "unavailable" };
    const body = (await response.json().catch(() => null)) as { items?: unknown } | null;
    if (body === null || typeof body.items !== "object" || body.items === null || Array.isArray(body.items)) {
      return { found: false, reason: "unavailable" };
    }
    return { found: true, items: body.items as Record<string, ProtectionItem> };
  }
}

export type ProtectionCacheOptions = {
  ttlMs?: number;
  failureTtlMs?: number;
  now?: () => number;
};

export type CachedProtection =
  | { kind: "unavailable"; reason: ProtectionFailureReason }
  | { kind: "ready"; items: Record<string, ProtectionItem>; fetchedAt: number }
  | { kind: "stale"; items: Record<string, ProtectionItem>; fetchedAt: number; reason: ProtectionFailureReason };

export class ProtectionCache {
  readonly #client: ProtectionClient;
  readonly #ttlMs: number;
  readonly #failureTtlMs: number;
  readonly #now: () => number;
  #state: CachedProtection = { kind: "unavailable", reason: "unreachable" };
  #lastFailedAt: number | null = null;
  #inflight: Promise<CachedProtection> | null = null;

  constructor(client: ProtectionClient, options: ProtectionCacheOptions = {}) {
    this.#client = client;
    this.#ttlMs = options.ttlMs ?? 30_000;
    this.#failureTtlMs = options.failureTtlMs ?? 2_000;
    this.#now = options.now ?? Date.now;
  }

  get current(): CachedProtection {
    return this.#state;
  }

  cachedItems(): Record<string, ProtectionItem> | null {
    return this.#state.kind === "unavailable" ? null : this.#state.items;
  }

  async read(force = false): Promise<CachedProtection> {
    const now = this.#now();
    if (!force && this.#state.kind === "ready" && now - this.#state.fetchedAt < this.#ttlMs) {
      return this.#state;
    }
    if (
      !force &&
      this.#state.kind !== "ready" &&
      this.#lastFailedAt !== null &&
      now - this.#lastFailedAt < this.#failureTtlMs
    ) {
      return this.#state;
    }
    if (this.#inflight !== null) {
      return this.#inflight;
    }
    const pending = this.#refresh();
    this.#inflight = pending;
    try {
      return await pending;
    } finally {
      if (this.#inflight === pending) {
        this.#inflight = null;
      }
    }
  }

  async #refresh(): Promise<CachedProtection> {
    const read = await this.#client.pull();
    if (read.found) {
      this.#lastFailedAt = null;
      this.#state = { kind: "ready", items: read.items, fetchedAt: this.#now() };
      return this.#state;
    }
    this.#lastFailedAt = this.#now();
    // Preserve previously cached items and verifiers across outages so shoppers holding
    // valid admissions fail open while direct purchases fail closed on stale state.
    if (this.#state.kind === "ready" || this.#state.kind === "stale") {
      this.#state = {
        kind: "stale",
        items: this.#state.items,
        fetchedAt: this.#state.fetchedAt,
        reason: read.reason,
      };
      return this.#state;
    }
    this.#state = { kind: "unavailable", reason: read.reason };
    return this.#state;
  }
}
