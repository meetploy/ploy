export interface JourneyProductEvent {
	eventId: string;
	name: string;
	occurredAt: string;
	source: "browser" | "server";
	actorId: string | null;
	anonymousId: string;
	properties: Record<string, unknown>;
	dimensions: Record<string, string>;
}

export interface JourneyWebEvent {
	eventId: string;
	path: string;
	occurredAt: string;
	sessionId: string;
	device: string;
	browser: string;
}

export interface JourneyRequest {
	id: string;
	requestId: string | null;
	traceId: string | null;
	timestamp: string | null;
	method: string | null;
	path: string | null;
	statusCode: number | null;
	wallTime: number | null;
}

export interface JourneyInput {
	product: JourneyProductEvent[];
	web: JourneyWebEvent[];
	requests: JourneyRequest[];
}

export type JourneyItemKind = "product" | "web" | "request";

export interface JourneyItem {
	id: string;
	kind: JourneyItemKind;
	at: string | null;
	title: string;
	label: string;
	tone: "default" | "warning" | "error";
	details: [string, string][];
}

export const SENSITIVE_ANALYTICS_CLASS = "ph-no-capture ph-mask";

export const JOURNEY_KIND_LABELS: Record<JourneyItemKind, string> = {
	product: "Product event",
	web: "Web pageview",
	request: "HTTP request",
};

export function personAssertionLabel(assertion: "browser" | "server") {
	return assertion === "server"
		? "Server-asserted profile"
		: "Browser-asserted profile";
}

export function personAssertionDescription(assertion: "browser" | "server") {
	return assertion === "server"
		? "Profile traits were asserted by your server. Activity can include browser contexts identified as this user; none of it is verified authentication."
		: "Profile traits were asserted from a browser with identify(). They are not verified authentication.";
}

export function productEventIdentityLabel(event: JourneyProductEvent) {
	if (event.actorId) {
		return "Verified Ploy Auth actor";
	}
	return event.source === "server" ? "Server event" : "Browser event";
}

function formatValue(value: unknown) {
	return typeof value === "string" ? value : (JSON.stringify(value) ?? "—");
}

function requestTone(statusCode: number | null): JourneyItem["tone"] {
	if (statusCode === null) {
		return "default";
	}
	if (statusCode >= 500) {
		return "error";
	}
	return statusCode >= 400 ? "warning" : "default";
}

export function journeyTimeline(journey: JourneyInput): JourneyItem[] {
	const items: JourneyItem[] = [
		...journey.product.map(
			(event): JourneyItem => ({
				id: `product:${event.eventId}`,
				kind: "product",
				at: event.occurredAt,
				title: event.name,
				label: productEventIdentityLabel(event),
				tone: "default",
				details: [
					...Object.entries(event.properties).map(
						([key, value]): [string, string] => [key, formatValue(value)],
					),
					...Object.entries(event.dimensions).map(
						([key, value]): [string, string] => [`dimension.${key}`, value],
					),
					...(event.actorId
						? [["Verified actor", event.actorId] as [string, string]]
						: []),
					["Event ID", event.eventId],
				],
			}),
		),
		...journey.web.map(
			(event): JourneyItem => ({
				id: `web:${event.eventId}`,
				kind: "web",
				at: event.occurredAt,
				title: event.path,
				label: `${event.browser} · ${event.device}`,
				tone: "default",
				details: [
					["Pageview ID", event.eventId],
					["Session", event.sessionId],
				],
			}),
		),
		...journey.requests.map(
			(request): JourneyItem => ({
				id: `request:${request.id}`,
				kind: "request",
				at: request.timestamp,
				title:
					[request.method, request.path].filter(Boolean).join(" ") || "Request",
				label:
					request.statusCode === null
						? "No status"
						: String(request.statusCode),
				tone: requestTone(request.statusCode),
				details: [
					["Request ID", request.requestId ?? request.id],
					["Trace ID", request.traceId ?? "—"],
					[
						"Wall time",
						request.wallTime === null ? "—" : `${request.wallTime} ms`,
					],
				],
			}),
		),
	];
	return items.sort((a, b) => {
		if (a.at === b.at) {
			return a.id.localeCompare(b.id);
		}
		if (!a.at) {
			return 1;
		}
		if (!b.at) {
			return -1;
		}
		return Date.parse(b.at) - Date.parse(a.at) || a.id.localeCompare(b.id);
	});
}
