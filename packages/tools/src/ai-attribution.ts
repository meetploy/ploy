/**
 * App-supplied request attribution for the Ploy AI proxy.
 *
 * Apps tag requests with `x-llmgateway-<key>` headers (LLM Gateway's metadata
 * convention). The proxy calls LLM Gateway with Ploy's own key, so those
 * headers are never forwarded raw: accepted keys are re-namespaced under
 * `x-llmgateway-app-`, and Ploy's own `x-llmgateway-ploy-*` attribution is
 * set afterwards. An app therefore cannot set, override or spoof a Ploy key or
 * an LLM Gateway control header.
 */

export const AI_ATTRIBUTION_HEADER_PREFIX = "x-llmgateway-";
export const AI_APP_ATTRIBUTION_PREFIX = "x-llmgateway-app-";
export const AI_PLOY_ATTRIBUTION_PREFIX = "x-llmgateway-ploy-";

/**
 * Ploy's own upstream `x-source`. LLM Gateway derives a request's source from
 * `x-source`, then `HTTP-Referer`, `X-Title` and `User-Agent`, so the proxy
 * strips all of those (see `buildUpstreamHeaders`) and sets this one.
 */
export const AI_UPSTREAM_SOURCE = "meetploy.com";
export const AI_UPSTREAM_USER_AGENT = "ploy-ai-proxy";

/**
 * Source headers an app may send in their plain form. They are kept as app
 * attribution under the given key unless the app also sent that key as
 * `x-llmgateway-<key>`.
 */
const SOURCE_HEADER_KEYS: readonly (readonly [string, string])[] = [
	["x-source", "source"],
	["http-referer", "referer"],
	["x-title", "title"],
	["x-openrouter-title", "title"],
];

// LLM Gateway stores every inbound x-llmgateway-* header in its log's
// customHeaders JSON without a count or size cap (customHeadersFrom in
// apps/gateway/src/chat/tools/extract-custom-headers.ts), so these limits only
// bound what an app may add. Ploy's seven ploy-* keys always fit next to them.
export const AI_ATTRIBUTION_LIMITS = {
	maxKeys: 16,
	maxKeyLength: 40,
	maxValueLength: 256,
	maxTotalLength: 2048,
} as const;

const KEY_PATTERN = new RegExp(
	`^[a-z0-9][a-z0-9-]{0,${String(AI_ATTRIBUTION_LIMITS.maxKeyLength - 1)}}$`,
);
const VALUE_PATTERN = /^[\x20-\x7e]+$/;
// Reserved namespaces and LLM Gateway control or response header names. The
// app- prefix already makes these inert upstream; rejecting them as well keeps
// the stored metadata unambiguous.
const RESERVED_KEY =
	/^(?:app|ploy|smart|prompt)(?:-|$)|^(?:thinking-type|key|cache)$/;

export interface AIAppAttribution {
	/** Accepted keys (without the `x-llmgateway-` prefix) and their values. */
	values: Record<string, string>;
	/** Number of attribution headers that were invalid or over a limit. */
	dropped: number;
}

export interface AIPloyAttribution {
	organizationId: string;
	projectId?: string;
	deploymentId?: string;
	tenantId?: string;
	taskId?: string;
	grantId?: string;
	requestId?: string;
}

export function appAttribution(incoming: Headers): AIAppAttribution {
	const candidates = new Map<string, string>();
	for (const [name, raw] of incoming) {
		if (name.startsWith(AI_ATTRIBUTION_HEADER_PREFIX)) {
			candidates.set(name.slice(AI_ATTRIBUTION_HEADER_PREFIX.length), raw);
		}
	}
	for (const [name, key] of SOURCE_HEADER_KEYS) {
		const raw = incoming.get(name);
		if (raw !== null && !candidates.has(key)) {
			candidates.set(key, raw);
		}
	}
	const values: Record<string, string> = {};
	let dropped = 0;
	let keys = 0;
	let total = 0;
	// Sorted, so the limits always keep the same keys for the same request.
	for (const [key, raw] of [...candidates].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	)) {
		const value = raw.trim();
		const size = key.length + value.length;
		if (
			!KEY_PATTERN.test(key) ||
			RESERVED_KEY.test(key) ||
			value.length > AI_ATTRIBUTION_LIMITS.maxValueLength ||
			!VALUE_PATTERN.test(value) ||
			keys >= AI_ATTRIBUTION_LIMITS.maxKeys ||
			total + size > AI_ATTRIBUTION_LIMITS.maxTotalLength
		) {
			dropped++;
			continue;
		}
		values[key] = value;
		keys++;
		total += size;
	}
	return { values, dropped };
}

/**
 * Writes app attribution first and Ploy's attribution last. Callers must have
 * removed every inbound `x-llmgateway-*` and source header from `headers`.
 */
export function setAIAttributionHeaders(
	headers: Headers,
	app: AIAppAttribution,
	ploy: AIPloyAttribution,
): void {
	for (const [key, value] of Object.entries(app.values)) {
		headers.set(`${AI_APP_ATTRIBUTION_PREFIX}${key}`, value);
	}
	headers.set("x-source", AI_UPSTREAM_SOURCE);
	headers.set("user-agent", AI_UPSTREAM_USER_AGENT);
	for (const [key, value] of [
		["organization", ploy.organizationId],
		["project", ploy.projectId],
		["deployment", ploy.deploymentId],
		["tenant", ploy.tenantId],
		["task", ploy.taskId],
		["grant", ploy.grantId],
		["request-id", ploy.requestId],
	] as const) {
		if (value) {
			headers.set(`${AI_PLOY_ATTRIBUTION_PREFIX}${key}`, value);
		} else {
			headers.delete(`${AI_PLOY_ATTRIBUTION_PREFIX}${key}`);
		}
	}
}
