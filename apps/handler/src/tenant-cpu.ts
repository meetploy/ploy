/**
 * Fair sharing of the handler's isolate thread between projects.
 *
 * Every deployment on a handler process shares one thread, so a project that
 * spends most of it slows every other project on the pod. The tail worker sees
 * each user worker invocation's CPU time and keeps a sliding window per
 * project. While the thread is busy, projects above their share are refused
 * new requests until their usage falls back inside the window; on an idle
 * thread nobody is refused, since a heavy project then delays no one.
 *
 * workerd only accepts handlers as named exports of a worker module, so the
 * tracker lives here rather than in tail.ts.
 */

import { userWorkerProjectId } from "./worker-id.js";

import type { TraceEvent } from "@meetploy/shared";

// Set by the dispatcher on every user worker request so the tail can attribute
// its CPU time.
export const TENANT_HEADER = "X-Ploy-Tenant";
// Window over which CPU time is compared, and the share of it the thread must
// be busy before anyone is refused.
export const TENANT_CPU_WINDOW_MS = 10_000;
export const TENANT_CPU_BUSY_SHARE = 0.8;
const BUCKET_MS = 1_000;
// How often the dispatcher refreshes the set of refused projects.
export const THROTTLED_TENANTS_REFRESH_MS = 1_000;
export const THROTTLED_TENANTS_PATH = "/_ploy/throttled-tenants";

/**
 * `TENANT_CPU_SHARE_LIMIT`: the share of the window one project may use on a
 * busy thread, between 0 and 1 exclusive. Unset or invalid turns throttling
 * off.
 */
export function parseTenantCpuShareLimit(
	raw: string | null | undefined,
): number | undefined {
	const value = Number(raw?.trim());
	return raw?.trim() && Number.isFinite(value) && value > 0 && value < 1
		? value
		: undefined;
}

export class TenantCpuTracker {
	// Bucket start → project → CPU milliseconds.
	private readonly buckets = new Map<number, Map<string, number>>();

	public constructor(private readonly now: () => number = Date.now) {}

	/**
	 * Records an invocation that just finished. Its CPU time is spread back over
	 * the buckets it could have run in, at most one bucket's length each, so a
	 * long invocation fills the window instead of overfilling one bucket.
	 */
	public record(tenant: string, cpuMs: number): void {
		if (!tenant || !(cpuMs > 0)) {
			return;
		}
		const current = Math.floor(this.now() / BUCKET_MS) * BUCKET_MS;
		this.prune(current);
		let remaining = Math.min(cpuMs, TENANT_CPU_WINDOW_MS);
		for (let bucketStart = current; remaining > 0; bucketStart -= BUCKET_MS) {
			const share = Math.min(remaining, BUCKET_MS);
			let bucket = this.buckets.get(bucketStart);
			if (!bucket) {
				bucket = new Map();
				this.buckets.set(bucketStart, bucket);
			}
			bucket.set(tenant, (bucket.get(tenant) ?? 0) + share);
			remaining -= share;
		}
	}

	/** Projects over `shareLimit` of the window while the thread is busy. */
	public throttled(shareLimit: number): string[] {
		this.prune(Math.floor(this.now() / BUCKET_MS) * BUCKET_MS);
		const totals = new Map<string, number>();
		let total = 0;
		for (const bucket of this.buckets.values()) {
			for (const [tenant, cpuMs] of bucket) {
				totals.set(tenant, (totals.get(tenant) ?? 0) + cpuMs);
				total += cpuMs;
			}
		}
		if (total < TENANT_CPU_BUSY_SHARE * TENANT_CPU_WINDOW_MS) {
			return [];
		}
		return [...totals]
			.filter(([, cpuMs]) => cpuMs >= shareLimit * TENANT_CPU_WINDOW_MS)
			.map(([tenant]) => tenant);
	}

	private prune(currentBucket: number): void {
		const oldest = currentBucket - TENANT_CPU_WINDOW_MS + BUCKET_MS;
		for (const start of this.buckets.keys()) {
			if (start < oldest) {
				this.buckets.delete(start);
			}
		}
	}
}

/** Answer for a request refused because its project is over its share. */
export function tenantThrottledResponse(): Response {
	return new Response(
		"This app is using more than its share of CPU on a busy server. Retry shortly.",
		{
			status: 503,
			headers: {
				"Cache-Control": "no-store",
				"Content-Type": "text/plain; charset=utf-8",
				"Retry-After": "2",
			},
		},
	);
}

interface TailFetcher {
	fetch: (url: string) => Promise<Response>;
}

/**
 * The dispatcher's view of the refused projects. Refreshed from the tail
 * worker at most once a second in the background, so a request never waits
 * on it.
 */
export class ThrottledTenants {
	private ids = new Set<string>();
	private fetchedAt = Number.NEGATIVE_INFINITY;
	private refreshing = false;

	public constructor(private readonly now: () => number = Date.now) {}

	public has(tenant: string): boolean {
		return this.ids.has(tenant);
	}

	/** Starts a refresh when the set is stale; returns it for waitUntil. */
	public refresh(tail: TailFetcher): Promise<void> | undefined {
		if (
			this.refreshing ||
			this.now() - this.fetchedAt < THROTTLED_TENANTS_REFRESH_MS
		) {
			return undefined;
		}
		this.refreshing = true;
		this.fetchedAt = this.now();
		return (async () => {
			try {
				const response = await tail.fetch(
					`http://log${THROTTLED_TENANTS_PATH}`,
				);
				if (response.ok) {
					const body = (await response.json()) as { tenants?: unknown };
					this.ids = new Set(
						Array.isArray(body.tenants)
							? body.tenants.filter(
									(tenant): tenant is string => typeof tenant === "string",
								)
							: [],
					);
				}
			} catch {
				// Keep the previous set; the next refresh tries again.
			} finally {
				this.refreshing = false;
			}
		})();
	}
}

/**
 * The project a user worker invocation ran for. The loader names user workers
 * after their project; when the runtime does not report that name, the header
 * the dispatcher set on the invocation is used, but only for an invocation of
 * the worker's default entrypoint. Requests on a named entrypoint, such as the
 * scoped-service loopback, carry headers the customer's code chose.
 */
export function invocationTenant(event: TraceEvent): string | undefined {
	const fromScript = userWorkerProjectId(event.scriptName);
	if (fromScript) {
		return fromScript;
	}
	if (event.entrypoint !== undefined && event.entrypoint !== null) {
		return undefined;
	}
	const headers = event.event?.request?.headers ?? {};
	return headers[TENANT_HEADER] ?? headers[TENANT_HEADER.toLowerCase()];
}
