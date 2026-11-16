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
	/** Number of `x-llmgateway-*` headers that were invalid or over a limit. */
	dropped: number;
}

export interface AIPloyAttribution {
	organizationId: string;
	projectId: string;
	deploymentId?: string;
	tenantId?: string;
	taskId?: string;
	grantId?: string;
	requestId: string;
}

export function appAttribution(incoming: Headers): AIAppAttribution {
	const values: Record<string, string> = {};
	let dropped = 0;
	let keys = 0;
	let total = 0;
	// Headers iterates lowercase names in sorted order, so the limits always
	// keep the same keys for the same request.
	for (const [name, raw] of incoming) {
		if (!name.startsWith(AI_ATTRIBUTION_HEADER_PREFIX)) {
			continue;
		}
		const key = name.slice(AI_ATTRIBUTION_HEADER_PREFIX.length);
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
 * removed every inbound `x-llmgateway-*` header from `headers` already.
 */
export function setAIAttributionHeaders(
	headers: Headers,
	app: AIAppAttribution,
	ploy: AIPloyAttribution,
): void {
	for (const [key, value] of Object.entries(app.values)) {
		headers.set(`${AI_APP_ATTRIBUTION_PREFIX}${key}`, value);
	}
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
