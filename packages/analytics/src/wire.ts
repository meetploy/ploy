export interface AnalyticsIdentity {
	distinctId: string;
	email?: string;
	organizationId?: string;
}
export const ANALYTICS_WIRE_VERSION = 1;
export const MAX_BATCH_EVENTS = 20;
export const MAX_BATCH_BYTES = 16 * 1024;
export type PropertyValue = string | number | boolean | null;
export type Properties = Record<string, PropertyValue>;
export interface EventContext {
	page?: { path: string; referrer?: string };
	campaign?: {
		source?: string;
		medium?: string;
		campaign?: string;
		term?: string;
		content?: string;
	};
	country?: string;
	device?: "desktop" | "mobile" | "tablet" | "unknown";
}
/** Money in integer minor units (cents); negative only on `$refund`. Server keys only. */
export interface AnalyticsRevenue {
	amountMinor: number;
	currency: string;
}
export const PURCHASE_EVENT = "$purchase";
export const REFUND_EVENT = "$refund";
export interface AnalyticsEvent {
	id: string;
	name: string;
	version: number;
	timestamp: string;
	anonymousId: string;
	identity?: AnalyticsIdentity;
	properties?: Properties;
	revenue?: AnalyticsRevenue;
	context?: EventContext;
}
export interface IngestBatch {
	version: 1;
	consent: true;
	events: AnalyticsEvent[];
}
export function validateProperties(properties: Properties): void {
	if (
		typeof properties !== "object" ||
		properties === null ||
		Array.isArray(properties)
	) {
		throw new Error("Properties must be an object of JSON scalars");
	}
	if (Object.keys(properties).length > 20) {
		throw new Error("At most 20 event properties are allowed");
	}
	for (const [key, value] of Object.entries(properties)) {
		if (
			!/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(key) ||
			!(
				value === null ||
				typeof value === "boolean" ||
				(typeof value === "string" && value.length <= 256) ||
				(typeof value === "number" && Number.isFinite(value))
			)
		) {
			throw new Error("Properties must be bounded JSON scalars");
		}
	}
}
export function validateRevenue(name: string, revenue: AnalyticsRevenue): void {
	if (
		!Number.isSafeInteger(revenue.amountMinor) ||
		revenue.amountMinor === 0 ||
		Math.abs(revenue.amountMinor) > 1000000000000 ||
		!/^[A-Z]{3}$/.test(revenue.currency) ||
		revenue.amountMinor < 0 !== (name === REFUND_EVENT)
	) {
		throw new Error(
			"Revenue needs nonzero integer minor units, negative only on $refund, and an ISO 4217 currency",
		);
	}
}
export function batchBody(events: AnalyticsEvent[]): string {
	return JSON.stringify({
		version: ANALYTICS_WIRE_VERSION,
		consent: true,
		events,
	} satisfies IngestBatch);
}
export function byteLength(value: string): number {
	return new TextEncoder().encode(value).byteLength;
}
export function normalizeBrowserContext(
	href: string,
	referrer?: string,
): EventContext {
	const url = new URL(href);
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		return {};
	}
	const campaign: NonNullable<EventContext["campaign"]> = {};
	for (const key of [
		"source",
		"medium",
		"campaign",
		"term",
		"content",
	] as const) {
		const value = normalizeCampaignValue(url.searchParams.get(`utm_${key}`));
		if (value) {
			campaign[key] = value;
		}
	}
	let origin: string | undefined;
	if (referrer) {
		try {
			const parsed = new URL(referrer);
			if (parsed.protocol === "https:" || parsed.protocol === "http:") {
				origin = parsed.origin;
			}
		} catch {
			/* Invalid referrers are omitted. */
		}
	}
	return {
		page: { path: url.pathname, ...(origin ? { referrer: origin } : {}) },
		...(Object.keys(campaign).length ? { campaign } : {}),
	};
}
export function normalizeCampaignValue(
	value: string | undefined | null,
): string | undefined {
	if (!value) {
		return undefined;
	}
	const normalized = value.trim().toLowerCase();
	return /^[a-z0-9][a-z0-9_. -]{0,63}$/.test(normalized)
		? normalized
		: undefined;
}
export function normalizeAnalyticsIdentity(
	identity: AnalyticsIdentity,
): AnalyticsIdentity {
	if (
		!identity ||
		typeof identity !== "object" ||
		Object.keys(identity).some(
			(key) => !["distinctId", "email", "organizationId"].includes(key),
		)
	) {
		throw new Error(
			"Only distinctId, email and organizationId identity traits are supported",
		);
	}
	const identifier = (value: unknown): string => {
		if (
			typeof value !== "string" ||
			!value.trim() ||
			value.trim().length > 128 ||
			/[\p{Cc}]/u.test(value)
		) {
			throw new Error(
				"Identify requires non-empty identifiers of at most 128 characters",
			);
		}
		return value.trim();
	};
	const distinctId = identifier(identity.distinctId);
	let email: string | undefined;
	if (identity.email !== undefined) {
		if (typeof identity.email !== "string") {
			throw new Error("Identity email must be an email address");
		}
		email = identity.email.trim().toLowerCase();
		if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
			throw new Error("Identity email must be an email address");
		}
	}
	return {
		distinctId,
		...(email !== undefined ? { email } : {}),
		...(identity.organizationId !== undefined
			? { organizationId: identifier(identity.organizationId) }
			: {}),
	};
}
