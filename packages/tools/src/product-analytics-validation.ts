import { createHash, createHmac } from "node:crypto";

import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { analyticsIdentitySchema } from "./analytics-identity-schema.js";

import type { ProductAnalyticsEventSchema } from "@meetploy/db";

export const MAX_BATCH_BYTES = 16384;
export const MAX_QUERY_EVENTS = 50000;
const eventName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
const propertyName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,47}$/);
const scalar = z.union([
	z.string().max(256),
	z.number().finite(),
	z.boolean(),
	z.null(),
]);
const shortString = z.string().max(256);
export const REVENUE_PROPERTY = "$revenue";
export const CURRENCY_PROPERTY = "$currency";
export const PURCHASE_EVENT = "$purchase";
export const REFUND_EVENT = "$refund";
export const MAX_REVENUE_MINOR = 1000000000000;
const builtInEvents = ["$identify", PURCHASE_EVENT, REFUND_EVENT] as const;
const BUILT_IN_EVENTS = new Set<string>(builtInEvents);
const currencies = new Set(Intl.supportedValuesOf("currency"));
export function isCurrency(value: string): boolean {
	return currencies.has(value);
}
const revenueSchema = z
	.object({
		amountMinor: z
			.number()
			.int()
			.refine((n) => n !== 0 && Math.abs(n) <= MAX_REVENUE_MINOR),
		currency: z.string().refine(isCurrency),
	})
	.strict();
const eventSchema = z
	.object({
		id: z.uuid(),
		name: z.union([eventName, z.enum(builtInEvents)]),
		version: z.number().int().min(1).max(1000).default(1),
		timestamp: z.iso.datetime({ offset: true }),
		anonymousId: z
			.string()
			.min(1)
			.max(128)
			.regex(/^[^\p{Cc}]+$/u),
		identity: analyticsIdentitySchema.optional(),
		properties: z
			.record(propertyName, scalar)
			.refine((p) => Object.keys(p).length <= 20)
			.default({}),
		revenue: revenueSchema.optional(),
		context: z
			.object({
				page: z
					.object({
						path: z.string().max(2048),
						referrer: z.string().max(2048).optional(),
					})
					.strict()
					.optional(),
				campaign: z
					.object({
						source: shortString.optional(),
						medium: shortString.optional(),
						campaign: shortString.optional(),
						term: shortString.optional(),
						content: shortString.optional(),
					})
					.strict()
					.optional(),
				country: z
					.string()
					.regex(/^[A-Za-z]{2}$/)
					.optional(),
				device: z.enum(["desktop", "mobile", "tablet", "unknown"]).optional(),
			})
			.strict()
			.optional(),
	})
	.strict();
export const incomingBatchSchema = z
	.object({
		version: z.literal(1),
		consent: z.literal(true),
		events: z.array(eventSchema).min(1).max(20),
	})
	.strict();
const originSchema = z
	.string()
	.max(256)
	.refine((value) => {
		try {
			const u = new URL(value);
			return (
				u.origin === value &&
				(u.protocol === "https:" ||
					(u.protocol === "http:" &&
						["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
			);
		} catch {
			return false;
		}
	}, "Use an exact HTTPS origin (HTTP allowed only on loopback)");
const propertyRule = z
	.object({
		type: z.enum(["string", "number", "boolean"]),
		required: z.boolean().optional(),
		redact: z.boolean().optional(),
	})
	.strict();
export const configInputSchema = z
	.object({
		enabled: z.boolean(),
		authIdentityEnabled: z.boolean().default(false),
		identifiedUsersEnabled: z.boolean().default(false),
		correlationEnabled: z.boolean().default(false),
		allowedOrigins: z.array(originSchema).max(20),
		eventSchemas: z
			.array(
				z
					.object({
						name: eventName,
						version: z.number().int().min(1).max(1000),
						properties: z
							.record(propertyName, propertyRule)
							.refine((p) => Object.keys(p).length <= 20),
					})
					.strict(),
			)
			.max(100)
			.refine(
				(s) =>
					new Set(s.map((e) => `${e.name}:${e.version}`)).size === s.length,
				"Duplicate event schema",
			),
		monthlyEventLimit: z.number().int().min(1).max(50000),
		retentionDays: z.number().int().min(1).max(30),
	})
	.strict();
export type AnalyticsConfigInput = z.infer<typeof configInputSchema>;
/** Accepted by saveAnalyticsConfig; omitted opt-in flags default to false. */
export type AnalyticsConfigRequest = z.input<typeof configInputSchema>;
export type IncomingEvent = z.infer<typeof eventSchema>;
export interface AnalyticsValidationConfig {
	projectId: string;
	pseudonymSecret: string;
	retentionDays: number;
	eventSchemas: ProductAnalyticsEventSchema[];
}
export function hashAnalyticsKey(key: string) {
	return createHash("sha256").update(key).digest("hex");
}
export function validateKeyOrigin(
	kind: "browser" | "server",
	origin: string | undefined,
	allowedOrigins: string[],
) {
	if (
		kind === "browser"
			? !origin || !allowedOrigins.includes(origin)
			: origin !== undefined
	) {
		throw new HTTPException(403, {
			message: "Analytics key origin is not allowed",
		});
	}
}
const sensitiveName =
	/password|secret|token|authorization|cookie|email|phone|address|ipAddress|userAgent|userId|sessionId|credit|card|ssn/i;
function privateValue(value: string) {
	return (
		/[?#]|\b(?:mozilla|applewebkit|chrome|safari|firefox|edg|curl|wget)\//i.test(
			value,
		) ||
		/[\p{Cc}@]|(?:https?:\/\/)|(?:\b\d{1,3}(?:\.\d{1,3}){3}\b)|(?:\b[0-9a-f]{0,4}:[0-9a-f:]+:[0-9a-f]{0,4}\b)|(?:\b\d{13,19}\b)/iu.test(
			value,
		)
	);
}
function dimension(value: string | undefined) {
	if (!value || privateValue(value)) {
		return undefined;
	}
	const normalized = value.trim().toLowerCase();
	return /^[a-z0-9][a-z0-9_. -]{0,63}$/.test(normalized)
		? normalized
		: undefined;
}
export function normalizeEvent(
	event: IncomingEvent,
	config: AnalyticsValidationConfig,
	source: "browser" | "server",
	now: Date,
) {
	const occurredAt = new Date(event.timestamp);
	if (
		occurredAt.getTime() < now.getTime() - 86400000 ||
		occurredAt.getTime() > now.getTime() + 300000
	) {
		throw new HTTPException(400, {
			message:
				"Event timestamp must be within the last 24 hours and no more than 5 minutes ahead",
		});
	}
	if (event.name === "$identify" && !event.identity) {
		throw new HTTPException(400, {
			message: "Identify requires identity data",
		});
	}
	if (event.revenue) {
		if (source !== "server") {
			throw new HTTPException(403, {
				message: "Revenue can only be sent with a server analytics key",
			});
		}
		if (
			event.name === "$identify" ||
			event.revenue.amountMinor < 0 !== (event.name === REFUND_EVENT)
		) {
			throw new HTTPException(400, {
				message:
					"Revenue is a negative amount on $refund and a positive amount on any other event",
			});
		}
	} else if (event.name === PURCHASE_EVENT || event.name === REFUND_EVENT) {
		throw new HTTPException(400, {
			message: `${event.name} requires revenue`,
		});
	}
	const schema = BUILT_IN_EVENTS.has(event.name)
		? { properties: {} }
		: config.eventSchemas.find(
				(s) => s.name === event.name && s.version === event.version,
			);
	if (!schema) {
		throw new HTTPException(400, { message: "Event schema is not registered" });
	}
	const properties: Record<string, string | number | boolean | null> = {};
	for (const [name, rule] of Object.entries(schema.properties)) {
		const value = event.properties[name];
		if (value === undefined) {
			if (rule.required) {
				throw new HTTPException(400, {
					message: "Required event property missing",
				});
			}
			continue;
		}
		if (value !== null && typeof value !== rule.type) {
			throw new HTTPException(400, { message: "Event property type mismatch" });
		}
		if (
			rule.redact ||
			sensitiveName.test(name.replaceAll("_", "")) ||
			/^ip$/i.test(name) ||
			(typeof value === "string" && privateValue(value))
		) {
			continue;
		}
		properties[name] = value;
	}
	if (
		Object.keys(event.properties).some(
			(k) => !Object.hasOwn(schema.properties, k),
		)
	) {
		throw new HTTPException(400, { message: "Unregistered event property" });
	}
	if (event.revenue) {
		properties[REVENUE_PROPERTY] = event.revenue.amountMinor;
		properties[CURRENCY_PROPERTY] = event.revenue.currency;
	}
	const dimensions: Record<string, string> = {};
	for (const [key, value] of Object.entries(event.context?.campaign ?? {})) {
		const d = dimension(value);
		if (d) {
			dimensions[`utm_${key}`] = d;
		}
	}
	const page = event.context?.page;
	if (page) {
		try {
			const u = new URL(page.path, "https://analytics.invalid");
			if (u.origin === "https://analytics.invalid") {
				const path = u.pathname
					.split("/")
					.map((s) =>
						privateValue(s) || /%|\d|[A-Z]|.{65}/.test(s) ? ":redacted" : s,
					)
					.join("/")
					.slice(0, 256);
				dimensions.path = path;
			}
		} catch {
			/* Malformed URLs are not persisted. */
		}
		if (page.referrer) {
			try {
				const u = new URL(page.referrer);
				if (
					["http:", "https:"].includes(u.protocol) &&
					!u.username &&
					!u.password &&
					!privateValue(u.hostname)
				) {
					dimensions.referrer = u.hostname.toLowerCase().slice(0, 128);
				}
			} catch {
				/* Malformed URLs are not persisted. */
			}
		}
	}
	if (event.context?.country) {
		dimensions.country = event.context.country.toUpperCase();
	}
	if (event.context?.device) {
		dimensions.device = event.context.device;
	}
	return {
		projectId: config.projectId,
		eventId: event.id,
		actorId: null,
		name: event.name,
		version: event.version,
		occurredAt,
		receivedAt: now,
		expiresAt: new Date(occurredAt.getTime() + config.retentionDays * 86400000),
		anonymousId: createHmac("sha256", config.pseudonymSecret)
			.update(config.projectId)
			.update("\0")
			.update(event.anonymousId)
			.digest("hex"),
		source,
		properties,
		dimensions,
	};
}
export function publicConfig(
	config: AnalyticsConfigRequest | undefined,
): AnalyticsConfigInput {
	return config
		? {
				enabled: config.enabled,
				authIdentityEnabled: config.authIdentityEnabled ?? false,
				identifiedUsersEnabled: config.identifiedUsersEnabled ?? false,
				correlationEnabled: config.correlationEnabled ?? false,
				allowedOrigins: config.allowedOrigins,
				eventSchemas: config.eventSchemas,
				monthlyEventLimit: config.monthlyEventLimit,
				retentionDays: config.retentionDays,
			}
		: {
				enabled: false,
				authIdentityEnabled: false,
				identifiedUsersEnabled: false,
				correlationEnabled: false,
				allowedOrigins: [],
				eventSchemas: [],
				monthlyEventLimit: 10000,
				retentionDays: 30,
			};
}
export function assertImmutableAnalyticsSchemas(
	previous: ProductAnalyticsEventSchema[],
	next: ProductAnalyticsEventSchema[],
): void {
	const canonical = (schema: ProductAnalyticsEventSchema) =>
		JSON.stringify(
			Object.entries(schema.properties)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([name, rule]) => [
					name,
					rule.type,
					rule.required ?? false,
					rule.redact ?? false,
				]),
		);
	for (const existing of previous) {
		const candidate = next.find(
			(schema) =>
				schema.name === existing.name && schema.version === existing.version,
		);
		if (!candidate || canonical(existing) !== canonical(candidate)) {
			throw new HTTPException(409, {
				message:
					"Existing analytics event schema versions are immutable; register a new version",
			});
		}
	}
}
export const MAX_QUERY_BYTES = 16 * 1024 * 1024;
