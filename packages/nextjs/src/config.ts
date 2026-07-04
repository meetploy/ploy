/**
 * Ploy skew-protection helpers for Next.js.
 *
 * Skew protection pins a client's framework-managed requests to the exact
 * deployment that served its initial page load, avoiding version-skew errors
 * (e.g. `ChunkLoadError`) when a new deployment goes live mid-session.
 *
 * For Next.js this is fully automatic — Ploy injects `NEXT_DEPLOYMENT_ID` at
 * build time, which Next.js reads natively to pin its own asset, navigation, and
 * prefetch requests. No configuration is required. Use {@link ployFetch} only to
 * pin your own custom `fetch` calls.
 *
 * @packageDocumentation
 */

/**
 * Reads the current deployment id that Next.js exposes on the client via the
 * `data-dpl-id` attribute it sets on the `<html>` element when a deployment id
 * is configured. Returns null when unavailable (e.g. skew protection disabled or
 * running on the server).
 */
function clientDeploymentId(): string | null {
	const doc = (
		globalThis as {
			document?: {
				documentElement?: { getAttribute: (name: string) => string | null };
			};
		}
	).document;
	return doc?.documentElement?.getAttribute("data-dpl-id") ?? null;
}

/**
 * `fetch` wrapper that pins your own client-side requests to the deployment that
 * served the page, so they stay in sync with the loaded client bundle.
 *
 * Framework-managed requests (asset, navigation, and prefetch requests) are
 * pinned automatically by Next.js; use this only for custom `fetch` calls you
 * make from client components. It is a no-op when skew protection is disabled.
 *
 * @example
 * ```ts
 * "use client";
 * import { ployFetch } from "@meetploy/nextjs/config";
 *
 * const res = await ployFetch("/api/profile");
 * ```
 */
export function ployFetch(
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> {
	const deploymentId = clientDeploymentId();
	if (!deploymentId) {
		return fetch(input, init);
	}
	// Seed from the Request's own headers (when `input` is a Request) so we don't
	// drop headers already on it (auth, cookies, content-type), then overlay any
	// `init.headers`, then add the pin.
	const headers = new Headers(
		input instanceof Request ? input.headers : undefined,
	);
	if (init?.headers) {
		new Headers(init.headers).forEach((value, key) => headers.set(key, value));
	}
	headers.set("x-deployment-id", deploymentId);
	return fetch(input, { ...init, headers });
}
