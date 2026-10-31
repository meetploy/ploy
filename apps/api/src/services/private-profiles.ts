import { getSandboxAuthToken } from "@/lib/sandbox-service-client.js";
import { privateProfileErrorCodes } from "@/routes/private-profile-contract.js";

import { requestSandbox } from "@meetploy/tools/sandbox-control";

import type { PrivateProfileOperations } from "@/routes/private-profiles.js";

export const relayPrivateProfiles: PrivateProfileOperations = async (
	action,
	scope,
	input,
) => {
	const token = getSandboxAuthToken();
	if (!token) {
		throw Object.assign(new Error("PROTECTION_UNAVAILABLE"), {
			code: "PROTECTION_UNAVAILABLE",
		});
	}
	let response: Response;
	try {
		response = await requestSandbox(
			"_private_profiles",
			"private-profiles/operation",
			{ action, scope, input },
			{ token, timeoutMs: 180000, throwOnError: false },
		);
	} catch {
		throw Object.assign(new Error("PRIVATE_PROFILE_OPERATION_UNCERTAIN"), {
			code: "PRIVATE_PROFILE_OPERATION_UNCERTAIN",
		});
	}
	if (!response.ok) {
		let code = "PRIVATE_PROFILE_OPERATION_UNCERTAIN";
		try {
			const body = (await response.json()) as { code?: unknown };
			if (
				typeof body.code === "string" &&
				(privateProfileErrorCodes as readonly string[]).includes(body.code)
			) {
				code = body.code;
			}
		} catch {}
		throw Object.assign(new Error(code), { code });
	}
	return await response.json();
};
