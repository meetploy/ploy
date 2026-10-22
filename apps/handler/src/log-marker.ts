// Signs the console markers the dispatcher logs for the tail worker.
//
// The tail attributes request logs, console logs and CPU time from markers the
// dispatcher writes into its own console. Dynamic workers log into the same
// tail and are reported without a script name, so a customer worker could log
// a copy of a marker and have its logs filed under another deployment. A
// marker therefore carries an HMAC that only the handler and the tail worker
// can compute, keyed by the platform token secret neither exposes to customer
// isolates.

import { getPloyTokenSecret } from "@meetploy/shared";

import {
	SERVICE_CALL_MARKER,
	type ServiceCallMarker,
} from "./scoped-service.js";

const SIGNATURE_CONTEXT = "ploy-log-marker";

let cachedKey: CryptoKey | undefined;

async function markerKey(): Promise<CryptoKey> {
	cachedKey ??= await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(getPloyTokenSecret()),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign", "verify"],
	);
	return cachedKey;
}

// The context and kind separate these signatures from the tokens signed with
// the same secret, which are base64url and never contain a newline.
function signedMessage(
	kind: string,
	fields: readonly string[],
): Uint8Array<ArrayBuffer> {
	return new TextEncoder().encode(
		[SIGNATURE_CONTEXT, kind, ...fields].join("\n"),
	);
}

function toHex(bytes: ArrayBuffer): string {
	return Array.from(new Uint8Array(bytes), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

function fromHex(value: string): Uint8Array<ArrayBuffer> | null {
	if (!/^(?:[0-9a-f]{2})+$/.test(value)) {
		return null;
	}
	const bytes = new Uint8Array(value.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
	}
	return bytes;
}

let warnedUnsigned = false;

/**
 * Signature over a marker's fields, in a fixed order. Without a usable secret
 * (a misconfigured self-hosted instance) the marker goes out unsigned: the tail
 * then ignores it and logs less, rather than every request failing.
 */
export async function signMarker(
	kind: string,
	fields: readonly string[],
): Promise<string> {
	try {
		return toHex(
			await crypto.subtle.sign(
				"HMAC",
				await markerKey(),
				signedMessage(kind, fields),
			),
		);
	} catch (error) {
		if (!warnedUnsigned) {
			warnedUnsigned = true;
			// eslint-disable-next-line no-console
			console.warn(
				"[handler] Cannot sign log markers; request logs are not recorded until PLOY_AI_TOKEN_SECRET is configured",
				error instanceof Error ? error.message : error,
			);
		}
		return "";
	}
}

/** Whether `signature` is the handler's signature over the marker's fields. */
export async function verifyMarker(
	kind: string,
	fields: readonly string[],
	signature: unknown,
): Promise<boolean> {
	if (typeof signature !== "string") {
		return false;
	}
	const bytes = fromHex(signature);
	if (!bytes) {
		return false;
	}
	try {
		return await crypto.subtle.verify(
			"HMAC",
			await markerKey(),
			bytes,
			signedMessage(kind, fields),
		);
	} catch {
		return false;
	}
}

export const REQUEST_SCOPE_MARKER = "__ployRequestScope";

export interface RequestScopeMarker {
	requestId: string;
	deploymentId: string;
	sig: string;
}

/** The scope marker the dispatcher logs once it knows a request's deployment. */
export async function requestScopeMarker(
	requestId: string,
	deploymentId: string,
): Promise<Record<typeof REQUEST_SCOPE_MARKER, RequestScopeMarker>> {
	return {
		[REQUEST_SCOPE_MARKER]: {
			requestId,
			deploymentId,
			sig: await signMarker("scope", [requestId, deploymentId]),
		},
	};
}

/** The scope a marker carries, or null unless the handler signed it. */
export async function verifyRequestScope(
	value: unknown,
): Promise<{ requestId: string; deploymentId: string } | null> {
	if (typeof value !== "object" || value === null) {
		return null;
	}
	const { requestId, deploymentId, sig } = value as Record<string, unknown>;
	if (typeof requestId !== "string" || typeof deploymentId !== "string") {
		return null;
	}
	return (await verifyMarker("scope", [requestId, deploymentId], sig))
		? { requestId, deploymentId }
		: null;
}

/** The marker the service entrypoint logs for a service-binding call. */
export async function serviceCallMarker(
	call: ServiceCallMarker,
): Promise<
	Record<typeof SERVICE_CALL_MARKER, ServiceCallMarker & { sig: string }>
> {
	return {
		[SERVICE_CALL_MARKER]: {
			...call,
			sig: await signMarker("service", serviceCallFields(call)),
		},
	};
}

function serviceCallFields(call: ServiceCallMarker): string[] {
	return [
		call.requestId,
		call.deploymentId,
		call.host,
		call.callerDeploymentId,
	];
}

/** The call a marker carries, or null unless the handler signed it. */
export async function verifyServiceCall(
	value: unknown,
): Promise<ServiceCallMarker | null> {
	if (typeof value !== "object" || value === null) {
		return null;
	}
	const { requestId, deploymentId, host, callerDeploymentId, sig } =
		value as Record<string, unknown>;
	if (
		typeof requestId !== "string" ||
		typeof deploymentId !== "string" ||
		typeof host !== "string" ||
		typeof callerDeploymentId !== "string"
	) {
		return null;
	}
	const call = { requestId, deploymentId, host, callerDeploymentId };
	return (await verifyMarker("service", serviceCallFields(call), sig))
		? call
		: null;
}
