/**
 * Detection of the Ploy handler route in a Next.js dev server.
 *
 * Cron triggers, like queue and workflow deliveries, are dispatched to
 * `/ploy-handler`, which the project re-exports from `@meetploy/nextjs`.
 * Without that route there is nothing to deliver to.
 */

import { waitForHttpReady } from "./http-ready.js";

export type PloyHandlerStatus = "ready" | "missing" | "unreachable";

/**
 * Wait for the dev server to answer, then check that the Ploy handler route
 * is mounted. The route's GET returns a `{ ploy: true }` marker.
 */
export async function waitForPloyHandler(
	handlerUrl: string,
	options: { timeoutMs?: number } = {},
): Promise<PloyHandlerStatus> {
	const response = await waitForHttpReady(handlerUrl, options);
	if (!response) {
		return "unreachable";
	}

	if (!response.ok) {
		return "missing";
	}

	try {
		const body = (await response.json()) as { ploy?: boolean };
		return body.ploy === true ? "ready" : "missing";
	} catch {
		return "missing";
	}
}

/** Explains how to mount the handler route the dispatcher needs. */
export function ployHandlerRouteHint(): string {
	return [
		"Cron triggers need the Ploy handler route. Create",
		"app/ploy-handler/[[...path]]/route.ts containing:",
		'  export { GET, POST } from "@meetploy/nextjs/handler";',
	].join("\n  ");
}
