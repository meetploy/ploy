/**
 * Unloads the workers of deployments that were replaced.
 *
 * The worker loader keeps every worker it has loaded until all of them together
 * exceed its memory budget. After a deploy the old copy of an app is of no more
 * use, but holds its memory. This keeps track of which deployment each host
 * serves and drops the copies that a newer one has replaced, once nobody has
 * asked for them for a while. A dropped copy finishes what it is doing, and an
 * address that still points to it loads it again.
 *
 * Every handler process decides for itself, from the requests it sees.
 */

const DEFAULT_DROP_AFTER_MS = 60_000;
const SWEEP_INTERVAL_MS = 1_000;
const MAX_ENTRIES = 10_000;
const MAX_CALLERS = 100;

/**
 * `REPLACED_WORKER_DROP_AFTER_MS`: how long a replaced worker stays loaded
 * without a new request. `0` turns dropping off.
 */
export function replacedWorkerDropAfterMs(raw: string | undefined): number {
	const value = raw?.trim();
	const parsed = Number(value);
	return value && Number.isInteger(parsed) && parsed >= 0
		? parsed
		: DEFAULT_DROP_AFTER_MS;
}

/** Puts the entry last, and removes the first ones of a map that is too large. */
function setLatest<T>(
	map: Map<string, T>,
	key: string,
	value: T,
	maxEntries = MAX_ENTRIES,
): void {
	map.delete(key);
	map.set(key, value);
	for (const oldest of map.keys()) {
		if (map.size <= maxEntries) {
			return;
		}
		map.delete(oldest);
	}
}

interface ServedDeployment {
	deploymentId?: string;
	/** The address serves this deployment for ever, as one of a commit does. */
	immutable?: boolean;
	serviceBindings?: { bindingName: string; targetDeploymentId: string }[];
}

export class OldCopies {
	private readonly served = new Map<
		string,
		{ deploymentId: string; immutable: boolean }
	>();
	// Deployment → when another one took its place on a host.
	private readonly replaced = new Map<string, number>();
	// Deployment → the last delivery that named it.
	private readonly delivered = new Map<string, number>();
	// Deployment → the deployments that called it through a service binding, and
	// when each did last.
	private readonly calls = new Map<string, Map<string, number>>();
	// Deployment → its newest loader id. A deployment gets another one when a
	// project it is bound to is deployed.
	private readonly newest = new Map<
		string,
		{ loaderId: string; since: number }
	>();
	private readonly copies = new Map<
		string,
		{ deploymentId: string; lastUsed: number }
	>();
	private nextSweep = 0;

	public constructor(private readonly now = () => Date.now()) {}

	/**
	 * A host was resolved to the deployment it serves now. Not for requests that
	 * name a deployment themselves, nor for an outdated answer.
	 */
	public resolved(host: string, deployment: ServedDeployment): void {
		if (!deployment.deploymentId) {
			return;
		}
		const bindings = deployment.serviceBindings ?? [];
		const immutable = deployment.immutable ?? false;
		if (this.serves(host, deployment.deploymentId, immutable)) {
			// Bindings that the new deployment no longer has keep nothing loaded.
			const current = new Set(
				bindings.map(({ bindingName }) => `${host}:${bindingName}`),
			);
			for (const key of this.served.keys()) {
				if (key.startsWith(`${host}:`) && !current.has(key)) {
					this.served.delete(key);
				}
			}
		}
		// A project that is only called through bindings has no requests of its own
		// that would show its deploys. Each binding counts by itself, because two of
		// them can lead to different branches of one project.
		for (const binding of bindings) {
			this.serves(
				`${host}:${binding.bindingName}`,
				binding.targetDeploymentId,
				immutable,
			);
		}
	}

	/**
	 * The worker is about to get a request. `delivered` is for a queue, cron or
	 * other delivery of the platform, which names the deployment itself, and
	 * `caller` for a deployment that calls through a service binding.
	 */
	public used(
		loaderId: string,
		deploymentId: string,
		delivered = false,
		caller?: string,
	): void {
		const now = this.now();
		setLatest(this.copies, loaderId, { deploymentId, lastUsed: now });
		if (this.newest.get(deploymentId)?.loaderId !== loaderId) {
			setLatest(this.newest, deploymentId, { loaderId, since: now });
		}
		if (delivered) {
			setLatest(this.delivered, deploymentId, now);
		}
		if (caller !== undefined && caller !== deploymentId) {
			const callers = this.calls.get(deploymentId) ?? new Map<string, number>();
			setLatest(callers, caller, now, MAX_CALLERS);
			setLatest(this.calls, deploymentId, callers);
		}
	}

	/**
	 * Drops replaced workers that nobody has asked for in `dropAfterMs`. Each is
	 * tried once. A worker that stays loaded after that is known here again from
	 * its next request, and the loader's memory budget can still unload it.
	 */
	public sweep(dropAfterMs: number, drop: (loaderId: string) => unknown): void {
		const now = this.now();
		if (now < this.nextSweep) {
			return;
		}
		this.nextSweep = now + SWEEP_INTERVAL_MS;
		for (const [loaderId, { deploymentId, lastUsed }] of this.copies) {
			const newest = this.newest.get(deploymentId);
			const outdated = newest !== undefined && newest.loaderId !== loaderId;
			const replacedAt = outdated
				? newest.since
				: this.replaced.get(deploymentId);
			if (
				replacedAt === undefined ||
				now - Math.max(replacedAt, lastUsed) < dropAfterMs
			) {
				continue;
			}
			if (!outdated && this.isNeeded(deploymentId, dropAfterMs)) {
				continue;
			}
			this.copies.delete(loaderId);
			drop(loaderId);
		}
	}

	/**
	 * Whether a deployment is in use although another one took its place on a
	 * host. After a rollback, deliveries or calls of other deployments can be all
	 * that reaches it. One soon after the deploy can still be left over from
	 * before it. A caller counts only while it is needed itself, which can change
	 * after its call, and deployments that only call each other are not.
	 */
	private isNeeded(
		deploymentId: string,
		dropAfterMs: number,
		seen = new Set<string>(),
	): boolean {
		if (seen.has(deploymentId)) {
			return false;
		}
		seen.add(deploymentId);
		const replacedAt = this.replaced.get(deploymentId);
		if (replacedAt === undefined || this.isServed(deploymentId)) {
			return true;
		}
		const countsFrom = replacedAt + dropAfterMs;
		if ((this.delivered.get(deploymentId) ?? -Infinity) >= countsFrom) {
			return true;
		}
		for (const [caller, calledAt] of this.calls.get(deploymentId) ?? []) {
			if (calledAt >= countsFrom && this.isNeeded(caller, dropAfterMs, seen)) {
				return true;
			}
		}
		return false;
	}

	/** Whether an address that follows deploys still leads to the deployment. */
	private isServed(deploymentId: string): boolean {
		for (const served of this.served.values()) {
			if (served.deploymentId === deploymentId && !served.immutable) {
				return true;
			}
		}
		return false;
	}

	/** Returns whether the host served another deployment before. */
	private serves(
		host: string,
		deploymentId: string,
		immutable: boolean,
	): boolean {
		const before = this.served.get(host)?.deploymentId;
		setLatest(this.served, host, { deploymentId, immutable });
		if (before === undefined || before === deploymentId) {
			return false;
		}
		setLatest(this.replaced, before, this.now());
		this.replaced.delete(deploymentId);
		return true;
	}
}
