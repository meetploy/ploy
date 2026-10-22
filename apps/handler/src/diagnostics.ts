import { isRequestId, parseDiagnosticEvent } from "@meetploy/shared";

import type { DiagnosticEvent } from "@meetploy/shared";

export interface DiagnosticEnv {
	PLOY_DIAGNOSTICS_ENABLED?: string;
	diagnostics?: {
		fetch: (url: string | Request, init?: RequestInit) => Promise<Response>;
	};
}
export async function sendDiagnostic(
	env: DiagnosticEnv,
	event: DiagnosticEvent,
): Promise<void> {
	if (
		env.PLOY_DIAGNOSTICS_ENABLED !== "true" ||
		!env.diagnostics ||
		!isRequestId(event.requestId)
	) {
		return;
	}
	// Let response headers/chunks flush before starting background telemetry I/O.
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	const safe = parseDiagnosticEvent(event);
	if (!safe) {
		return;
	}
	return await env.diagnostics
		.fetch("http://diagnostics/diagnostics", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(safe),
			signal: AbortSignal.timeout(1000),
		})
		.then((response) => {
			if (!response.ok) {
				throw new Error("Diagnostic collector unavailable");
			}
		})
		.catch(() => {
			// eslint-disable-next-line no-console
			console.warn("[handler] Diagnostic delivery failed");
		});
}
