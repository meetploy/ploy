import { SERVICE_UNAVAILABLE_RUNTIME_CODE } from "./service-unavailable-runtime.js";

/** Header the platform sets on a request that delivers an inbound email. */
export const EMAIL_TRIGGER_HEADER = "X-Ploy-Email-Trigger";

/**
 * Runtime injected for Ploy Email. `service` is the deployment-scoped
 * internal service in production and a plain fetcher to the emulator during
 * `ploy dev`; `endpoint` ends in `/email/`. Refusals surface as an
 * `EmailError` with the platform's error `code`. Shared verbatim by the
 * emulator (virtual module) and the production handler (workerd module).
 *
 * - `initializeEmail(service, endpoint)` is `env.<binding>`: `send()`.
 * - `createInboundEmail(request, service, endpoint)` turns a delivery request
 *   (raw MIME body plus `X-Ploy-Email-*` headers) into the message passed to
 *   the worker's `email()` handler. `result()` reports whether it rejected.
 */
export const EMAIL_RUNTIME_CODE = `
var EMAIL_FETCH_TIMEOUT_MS = 30000;
var MAX_FORWARD_EMAIL_BYTES = 10 * 1024 * 1024;
var MAX_EMAIL_HEADER_BYTES = 256 * 1024;
${SERVICE_UNAVAILABLE_RUNTIME_CODE}

function __ployEmailError(status, data) {
	const error = new Error((data && data.message) || "The email could not be sent (" + status + ")");
	error.name = "EmailError";
	error.code = (data && data.code) || "send_failed";
	error.status = status;
	return error;
}

async function __ployEmailRequest(service, url, init) {
	const response = await fetchBoundService("internal", service, url, init, EMAIL_FETCH_TIMEOUT_MS);
	const data = await response.json().catch(() => null);
	if (!response.ok) {
		throw __ployEmailError(response.status, data);
	}
	return data;
}

function __ployEmailCall(service, url, body) {
	return __ployEmailRequest(service, url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function __ployParseEmailHeaders(raw) {
	const head = new TextDecoder().decode(raw.subarray(0, Math.min(raw.byteLength, MAX_EMAIL_HEADER_BYTES)));
	const end = head.search(/\\r?\\n\\r?\\n/);
	const block = (end === -1 ? head : head.slice(0, end)).replace(/\\r?\\n[ \\t]+/g, " ");
	const headers = new Headers();
	for (const line of block.split(/\\r?\\n/)) {
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		try {
			headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
		} catch {
			// Skip header names or values the Headers class refuses.
		}
	}
	return headers;
}

function __ployHeaderObject(headers) {
	if (!headers) return undefined;
	if (headers instanceof Headers) return Object.fromEntries(headers.entries());
	return headers;
}

export function initializeEmail(service, endpoint) {
	return {
		async send(message) {
			const data = await __ployEmailCall(service, endpoint + "send", message);
			return { id: data.id, messageId: data.messageId };
		},
	};
}

export async function createInboundEmail(request, service, endpoint) {
	const id = request.headers.get("X-Ploy-Email-Id") || "";
	const raw = new Uint8Array(await request.arrayBuffer());
	const base = endpoint + "inbound/" + encodeURIComponent(id) + "/";
	let rejectReason = null;
	const message = {
		from: request.headers.get("X-Ploy-Email-From") || "",
		to: request.headers.get("X-Ploy-Email-To") || "",
		headers: __ployParseEmailHeaders(raw),
		rawSize: raw.byteLength,
		get raw() {
			return new ReadableStream({
				start(controller) {
					controller.enqueue(raw.slice());
					controller.close();
				},
			});
		},
		setReject(reason) {
			rejectReason = String(reason || "Rejected by the worker").slice(0, 1000);
		},
		async forward(rcptTo, headers) {
			if (raw.byteLength > MAX_FORWARD_EMAIL_BYTES) {
				throw __ployEmailError(400, { code: "invalid_request", message: "Messages larger than 10 MB cannot be forwarded." });
			}
			const requestHeaders = { "Content-Type": "message/rfc822" };
			const extra = __ployHeaderObject(headers);
			if (extra) requestHeaders["X-Email-Headers"] = JSON.stringify(extra);
			await __ployEmailRequest(service, base + "forward?" + new URLSearchParams({ to: String(rcptTo) }).toString(), {
				method: "POST",
				headers: requestHeaders,
				body: raw,
			});
		},
		async reply(options) {
			const data = await __ployEmailCall(service, base + "reply", options || {});
			return { id: data.id, messageId: data.messageId };
		},
	};
	return {
		message,
		result() {
			return rejectReason ? { success: true, rejected: rejectReason } : { success: true };
		},
	};
}
`;
