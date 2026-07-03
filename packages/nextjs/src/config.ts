/**
 * Ploy skew-protection integration for Next.js.
 *
 * Skew protection pins a client's framework-managed requests to the exact
 * deployment that served its initial page load, avoiding version-skew errors
 * (e.g. `ChunkLoadError`) when a new deployment goes live mid-session.
 *
 * @packageDocumentation
 */

// Minimal structural type so this package does not need a hard dependency on
// `next`. Compatible with `NextConfig`.
type NextConfigLike = Record<string, unknown> & { deploymentId?: string };

/**
 * Wrap your Next.js config to enable Ploy skew protection.
 *
 * When skew protection is enabled for the deployment (the default), this sets
 * Next's `deploymentId`, which makes Next.js append `?dpl=<id>` to all
 * framework-managed requests — static JS/CSS chunks, RSC navigations, and
 * prefetches — so they resolve to the deployment that served the page. No other
 * wiring is required.
 *
 * @example
 * ```ts
 * // next.config.ts
 * import { withPloy } from "@meetploy/nextjs/config";
 *
 * export default withPloy({
 *   // ...your Next.js config
 * });
 * ```
 */
export function withPloy<T extends NextConfigLike>(nextConfig: T = {} as T): T {
	if (
		process.env.PLOY_SKEW_PROTECTION === "1" &&
		process.env.PLOY_DEPLOYMENT_ID
	) {
		return { ...nextConfig, deploymentId: process.env.PLOY_DEPLOYMENT_ID };
	}
	return nextConfig;
}

/**
 * `fetch` wrapper that pins your own client-side requests to the deployment
 * that served the page, so they stay in sync with the loaded client bundle.
 *
 * Framework-managed requests are pinned automatically by {@link withPloy}; use
 * this only for custom `fetch` calls you make from client components. It is a
 * no-op when skew protection is disabled.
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
	// Populated in the client bundle by Next.js when `deploymentId` is set.
	const deploymentId = process.env.NEXT_DEPLOYMENT_ID;
	if (!deploymentId) {
		return fetch(input, init);
	}
	const headers = new Headers(init?.headers);
	headers.set("x-deployment-id", deploymentId);
	return fetch(input, { ...init, headers });
}
