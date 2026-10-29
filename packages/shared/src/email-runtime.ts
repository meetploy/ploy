import {
	createEmailError,
	createInboundEmailMessage,
} from "./email-inbound-runtime.js";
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
 *   The message itself comes from the shared createInboundEmailMessage
 *   (email-inbound-runtime.ts), which the Next.js dev handler also uses.
 */
export const EMAIL_RUNTIME_CODE = `
var EMAIL_FETCH_TIMEOUT_MS = 30000;
${SERVICE_UNAVAILABLE_RUNTIME_CODE}

var __ployEmailError = ${createEmailError.toString()};

var __ployCreateInboundEmailMessage = ${createInboundEmailMessage.toString()};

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

export function initializeEmail(service, endpoint) {
	return {
		async send(message) {
			const data = await __ployEmailCall(service, endpoint + "send", message);
			return { id: data.id, messageId: data.messageId };
		},
	};
}

export function createInboundEmail(request, service, endpoint) {
	return __ployCreateInboundEmailMessage(
		request,
		(path, init) => __ployEmailRequest(service, endpoint + path, init),
		__ployEmailError,
	);
}
`;
