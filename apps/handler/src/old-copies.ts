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

/** `<app>--<commit>` addresses serve one deployment for ever. */
function isCommitHost(host: string): boolean {
	const [label] = host.split(".");
	return (
		label.includes("--") && !label.includes("---") && !label.startsWith("xn--")
	);
}

/** Puts the entry last, and removes the first ones of a map that is too large. */
function setLatest<T>(map: Map<string, T>, key: string, value: T): void {
	map.delete(key);
	map.set(key, value);
	for (const oldest of map.keys()) {
		if (map.size <= MAX_ENTRIES) {
			return;
		}
		map.delete(oldest);
	}
}

interface ServedDeployment {
	deploymentId?: string;
	serviceBindings?: { bindingName: string; targetDeploymentId: string }[];
}

export class OldCopies {
	private readonly served = new Map<string, string>();
	// Deployment → when another one took its place on a host.
	private readonly replaced = new Map<string, number>();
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
	public resolved(
		host: string,
		deployment: ServedDeployment,
		dropAfterMs: number,
	): void {
		if (!deployment.deploymentId) {
			return;
		}
		this.serves(
			host,
			deployment.deploymentId,
			!isCommitHost(host),
			dropAfterMs,
		);
		// A project that is only called through bindings has no requests of its own
		// that would show its deploys. Each binding counts by itself, because two of
		// them can lead to different branches of one project.
		for (const binding of deployment.serviceBindings ?? []) {
			this.serves(
				`${host}:${binding.bindingName}`,
				binding.targetDeploymentId,
				true,
				dropAfterMs,
			);
		}
	}

	/** The worker is about to get a request. */
	public used(loaderId: string, deploymentId: string): void {
		const now = this.now();
		setLatest(this.copies, loaderId, { deploymentId, lastUsed: now });
		if (this.newest.get(deploymentId)?.loaderId !== loaderId) {
			setLatest(this.newest, deploymentId, { loaderId, since: now });
		}
	}

	/** Drops replaced workers that nobody has asked for in `dropAfterMs`. */
	public sweep(dropAfterMs: number, drop: (loaderId: string) => unknown): void {
		const now = this.now();
		if (now < this.nextSweep) {
			return;
		}
		this.nextSweep = now + SWEEP_INTERVAL_MS;
		for (const [loaderId, { deploymentId, lastUsed }] of this.copies) {
			const newest = this.newest.get(deploymentId);
			const replacedAt =
				newest && newest.loaderId !== loaderId
					? newest.since
					: this.replaced.get(deploymentId);
			if (
				replacedAt !== undefined &&
				now - Math.max(replacedAt, lastUsed) >= dropAfterMs
			) {
				this.copies.delete(loaderId);
				drop(loaderId);
			}
		}
	}

	private serves(
		host: string,
		deploymentId: string,
		canMove: boolean,
		dropAfterMs: number,
	): void {
		const now = this.now();
		const before = this.served.get(host);
		setLatest(this.served, host, deploymentId);
		if (before !== undefined && before !== deploymentId) {
			setLatest(this.replaced, before, now);
			this.replaced.delete(deploymentId);
			return;
		}
		// Another host still serves a deployment that was replaced on one. Hosts
		// learn of a deploy at different times, so this only counts after a while.
		const replacedAt = this.replaced.get(deploymentId);
		if (
			canMove &&
			replacedAt !== undefined &&
			now - replacedAt >= dropAfterMs
		) {
			this.replaced.delete(deploymentId);
		}
	}
}
