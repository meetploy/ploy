/**
 * Whether the sandbox service's provider enforces a per-launch TTL, as the
 * service itself reports it (`GET /v1/sandboxes/capabilities`, true only for a
 * runtime with `enforcesLaunchTtl`, i.e. Boat). Sandbox bindings advertise
 * `capabilities.launchTtlSeconds` and send `get(id, { ttlSeconds })` only when
 * this is true; any failure or unexpected answer counts as unsupported.
 */
interface CapabilityFetcher {
	fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

const POSITIVE_TTL_MS = 5 * 60_000;
const NEGATIVE_TTL_MS = 30_000;
const TIMEOUT_MS = 2_000;

let cached: { value: boolean; until: number } | undefined;

export async function sandboxLaunchTtlSupported(
	sandbox: CapabilityFetcher | undefined,
	now: number = Date.now(),
): Promise<boolean> {
	if (!sandbox) {
		return false;
	}
	if (cached && cached.until > now) {
		return cached.value;
	}
	let value = false;
	try {
		const response = await sandbox.fetch(
			"http://sandbox/v1/sandboxes/capabilities",
			{ signal: AbortSignal.timeout(TIMEOUT_MS) },
		);
		if (response.ok) {
			const body: unknown = await response.json();
			value =
				typeof body === "object" &&
				body !== null &&
				(body as { launchTtlSeconds?: unknown }).launchTtlSeconds === true;
		}
	} catch {
		value = false;
	}
	cached = {
		value,
		until: now + (value ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS),
	};
	return value;
}

/** Test seam: forget the cached answer. */
export function resetSandboxCapabilities(): void {
	cached = undefined;
}
