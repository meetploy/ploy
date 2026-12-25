/** Longest an invocation waits for the sandbox service's answer. */
export const SANDBOX_CAPABILITIES_TIMEOUT_MS = 2000;

/**
 * How long requests go without asking again after a failed answer, so that
 * they do not each wait for a service that is away.
 */
export const SANDBOX_CAPABILITIES_PAUSE_MS = 5000;

/**
 * Runtime module loaded next to every deployment with sandbox bindings. Before
 * an invocation's handler runs, it asks the sandbox service whether its
 * provider enforces a launch TTL (`GET /v1/sandboxes/capabilities`), which the
 * bindings report as `capabilities.launchTtlSeconds`.
 *
 * Only a clear yes counts, and a loaded worker keeps it: the bindings always
 * send the TTL, and the service refuses it if it ever stops enforcing it. A
 * failed answer is never kept, because a loaded worker can outlive any outage.
 * The next request after the pause asks again, and every cron pass does.
 *
 * Each invocation asks for itself, because a request must not wait for another
 * request's I/O. The pause starts only with a failed answer, so requests that
 * arrive together in a new copy all get the real answer.
 */
export const SANDBOX_CAPABILITIES_RUNTIME_CODE = `
let enforcesLaunchTtl = false;
let askAgainAt = 0;

const capabilities = Object.freeze({
	get launchTtlSeconds() { return enforcesLaunchTtl; },
});

async function askLaunchTtl(service) {
	try {
		const response = await service.fetch("http://sandbox/v1/sandboxes/capabilities", {
			signal: AbortSignal.timeout(${String(SANDBOX_CAPABILITIES_TIMEOUT_MS)}),
		});
		return response.status === 200 && (await response.json())?.launchTtlSeconds === true;
	} catch {
		return false;
	}
}

export async function sandboxCapabilities(service, isCron) {
	if (!enforcesLaunchTtl && (isCron || Date.now() >= askAgainAt)) {
		if (await askLaunchTtl(service)) {
			enforcesLaunchTtl = true;
		} else {
			askAgainAt = Date.now() + ${String(SANDBOX_CAPABILITIES_PAUSE_MS)};
		}
	}
	return capabilities;
}
`;
