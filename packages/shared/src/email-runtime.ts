import { SERVICE_UNAVAILABLE_RUNTIME_CODE } from "./service-unavailable-runtime.js";

/**
 * Runtime injected as env.<binding> for Ploy Email. `service` is the
 * deployment-scoped internal service in production and a plain fetcher to the
 * emulator during `ploy dev`; `endpoint` ends in `/email/`. Refusals surface
 * as an `EmailError` with the platform's error `code`. Shared verbatim by the
 * emulator (virtual module) and the production handler (workerd module).
 */
export const EMAIL_RUNTIME_CODE = `
var EMAIL_FETCH_TIMEOUT_MS = 30000;
${SERVICE_UNAVAILABLE_RUNTIME_CODE}

function __ployEmailError(status, data) {
	const error = new Error((data && data.message) || "The email could not be sent (" + status + ")");
	error.name = "EmailError";
	error.code = (data && data.code) || "send_failed";
	error.status = status;
	return error;
}

async function __ployEmailCall(service, endpoint, path, body) {
	const response = await fetchBoundService("internal", service, endpoint + path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	}, EMAIL_FETCH_TIMEOUT_MS);
	const data = await response.json().catch(() => null);
	if (!response.ok) {
		throw __ployEmailError(response.status, data);
	}
	return data;
}

export function initializeEmail(service, endpoint) {
	return {
		async send(message) {
			const data = await __ployEmailCall(service, endpoint, "send", message);
			return { id: data.id };
		},
	};
}
`;
