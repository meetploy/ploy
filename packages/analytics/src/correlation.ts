let current: string | undefined;
let listening = false;
function announce() {
	if (current && !correlationAllowed()) {
		return;
	}
	window.dispatchEvent(
		new CustomEvent("ploy:analytics-context", {
			detail: { id: current ?? null },
		}),
	);
}
export function publishAnalyticsContext(id: string): void {
	if (
		typeof window === "undefined" ||
		!correlationAllowed() ||
		!isContextId(id)
	) {
		return;
	}
	current = id;
	if (!listening) {
		window.addEventListener("ploy:analytics-context-request", announce);
		listening = true;
	}
	announce();
}
export function clearAnalyticsContext(id: string): void {
	if (typeof window === "undefined" || current !== id) {
		return;
	}
	current = undefined;
	window.removeEventListener("ploy:analytics-context-request", announce);
	listening = false;
	announce();
}
export async function correlatedFetch(
	id: string | undefined,
	input: RequestInfo | URL,
	init?: RequestInit,
): Promise<Response> {
	// Native normalization also handles Requests from another window/realm.
	const target =
		typeof input === "string" && typeof location !== "undefined"
			? new URL(input, location.href).href
			: input;
	const request = new Request(target, init);
	const headers = new Headers(request.headers);
	headers.delete("X-Ploy-Analytics-Context");
	headers.delete("Ploy-Analytics-Context");
	const sameOrigin =
		typeof location !== "undefined" &&
		new URL(request.url).origin === location.origin;
	const attach = isContextId(id) && sameOrigin && correlationAllowed();
	if (attach) {
		headers.set("Ploy-Analytics-Context", id);
	}
	return await globalThis.fetch(request, {
		headers,
		...(attach ? { redirect: "error" as const } : {}),
	});
}
function correlationAllowed(): boolean {
	return (
		typeof navigator === "undefined" ||
		((navigator as Navigator & { globalPrivacyControl?: boolean })
			.globalPrivacyControl !== true &&
			navigator.doNotTrack !== "1")
	);
}
function isContextId(id: unknown): id is string {
	return (
		typeof id === "string" &&
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
	);
}
