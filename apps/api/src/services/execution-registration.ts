import { getSandboxAuthToken } from "@/lib/sandbox-service-client.js";

import { createExecutionRegistrationGateway } from "@meetploy/sandbox-core";
import { requestSandbox } from "@meetploy/tools/sandbox-control";

/** No source private key or provider credential is forwarded; only the bounded signed frame. */
export const executionRegistrationGateway = createExecutionRegistrationGateway(
	async (path, request) => {
		const token = getSandboxAuthToken();
		if (!token) {
			return Response.json(
				{ code: "EXECUTION_REGISTRATION_UNAVAILABLE" },
				{ status: 503, headers: { "Cache-Control": "no-store" } },
			);
		}
		try {
			return await requestSandbox(
				"_private_execution",
				`registration/${encodeURIComponent(request.issuerId)}/${path}`,
				request,
				{ token, timeoutMs: 30000, throwOnError: false },
			);
		} catch {
			return Response.json(
				{
					code:
						request.action === "register-initial"
							? "EXECUTION_REGISTRATION_UNCERTAIN"
							: "EXECUTION_REGISTRATION_UNAVAILABLE",
				},
				{ status: 503, headers: { "Cache-Control": "no-store" } },
			);
		}
	},
);
