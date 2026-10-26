interface ExpiringEntry<T> {
	value: T;
	expiresAt: number;
	weight: number;
}

interface MemorySWRValue<T> {
	value: T;
	cachedAt: number;
	staleAt: number;
	expiresAt: number;
}

export class ExpiringMemoryCache<T> {
	private readonly entries = new Map<string, ExpiringEntry<T>>();
	private totalWeight = 0;

	/**
	 * Evicts least recently used entries once either `maxEntries` or the summed
	 * entry weights exceed their limit.
	 */
	public constructor(
		private readonly maxEntries = 10_000,
		private readonly maxWeight = Number.POSITIVE_INFINITY,
	) {}

	public get(key: string): T | null {
		const now = Date.now();
		const entry = this.entries.get(key);

		if (!entry) {
			return null;
		}

		if (entry.expiresAt <= now) {
			this.delete(key);
			return null;
		}

		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.value;
	}

	public set(key: string, value: T, ttlMs: number, weight = 1): void {
		const now = Date.now();

		this.pruneExpired(now);
		this.delete(key);
		if (weight > this.maxWeight) {
			return;
		}
		this.entries.set(key, {
			value,
			expiresAt: now + ttlMs,
			weight,
		});
		this.totalWeight += weight;
		this.evictOverflow();
	}

	public delete(key: string): void {
		const entry = this.entries.get(key);
		if (!entry) {
			return;
		}
		this.entries.delete(key);
		this.totalWeight -= entry.weight;
	}

	private pruneExpired(now: number): void {
		for (const [key, entry] of this.entries) {
			if (entry.expiresAt > now) {
				continue;
			}
			this.delete(key);
		}
	}

	private evictOverflow(): void {
		while (
			this.entries.size > this.maxEntries ||
			this.totalWeight > this.maxWeight
		) {
			const oldestKey = this.entries.keys().next().value;
			if (oldestKey === undefined) {
				return;
			}
			this.delete(oldestKey);
		}
	}
}

export interface MemorySWROptions {
	freshMs: number;
	staleMs: number;
}

export class MemorySWRCache<T> {
	private readonly entries = new Map<string, MemorySWRValue<T>>();
	private readonly inflight = new Map<string, Promise<T>>();

	public constructor(private readonly maxEntries = 10_000) {}

	/** Call after stopping new requests, before closing factory dependencies. */
	public async drain(): Promise<void> {
		while (this.inflight.size > 0) {
			await Promise.allSettled(this.inflight.values());
		}
	}

	public async get(
		key: string,
		factory: () => Promise<T>,
		options: MemorySWROptions,
	): Promise<T> {
		const now = Date.now();
		const cached = this.getEntry(key, now);

		if (cached && now < cached.staleAt) {
			return cached.value;
		}

		if (cached && now < cached.expiresAt) {
			if (!this.inflight.has(key)) {
				const refreshPromise = this.loadAndStore(key, factory, options).catch(
					(error: unknown) => {
						void error;
						return cached.value;
					},
				);
				this.inflight.set(key, refreshPromise);
			}

			return cached.value;
		}

		const inflight = this.inflight.get(key);
		if (inflight) {
			return await inflight;
		}

		const promise = this.loadAndStore(key, factory, options);
		this.inflight.set(key, promise);

		try {
			return await promise;
		} catch (error) {
			if (cached) {
				return cached.value;
			}
			throw error;
		}
	}

	private getEntry(key: string, now: number): MemorySWRValue<T> | null {
		const entry = this.entries.get(key);

		if (!entry) {
			return null;
		}

		if (entry.expiresAt <= now) {
			this.entries.delete(key);
			return null;
		}

		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry;
	}

	private async loadAndStore(
		key: string,
		factory: () => Promise<T>,
		options: MemorySWROptions,
	): Promise<T> {
		try {
			const value = await factory();
			const now = Date.now();

			this.pruneExpired(now);
			this.entries.delete(key);
			this.entries.set(key, {
				value,
				cachedAt: now,
				staleAt: now + options.freshMs,
				expiresAt: now + options.freshMs + options.staleMs,
			});
			this.evictOverflow();
			return value;
		} finally {
			this.inflight.delete(key);
		}
	}

	private pruneExpired(now: number): void {
		for (const [key, entry] of this.entries) {
			if (entry.expiresAt > now) {
				continue;
			}
			this.entries.delete(key);
		}
	}

	private evictOverflow(): void {
		while (this.entries.size > this.maxEntries) {
			const oldestKey = this.entries.keys().next().value;
			if (!oldestKey) {
				return;
			}
			this.entries.delete(oldestKey);
		}
	}
}
