import { isIP } from "node:net";

import {
	servingIdentityKey,
	validateServingPolicy,
} from "./serving-readiness.js";

import type { PublicationFamily } from "./serving-publication.js";
import type { ServingPolicy } from "./serving-readiness.js";

export interface GatewayServingProfile {
	gatewayAddresses: string[];
	plannedFamilies: PublicationFamily[];
	wildcardServername?: string;
	policy: ServingPolicy;
}

/** No production timing/family defaults: pins and reviewed policy must be explicitly configured. */
export function parseGatewayServingProfile(
	value: string | undefined,
): GatewayServingProfile | null {
	if (!value) {
		return null;
	}
	let input: unknown;
	try {
		input = JSON.parse(value);
	} catch {
		throw new Error("Invalid Gateway serving profile JSON");
	}
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error("Invalid Gateway serving profile");
	}
	const data = input as Record<string, unknown>;
	if (
		!Array.isArray(data.gatewayAddresses) ||
		!data.gatewayAddresses.length ||
		data.gatewayAddresses.some(
			(address) =>
				typeof address !== "string" ||
				!isIP(address) ||
				address.includes("%") ||
				address.toLowerCase().startsWith("::ffff:"),
		)
	) {
		throw new Error("Explicit trusted Gateway IP pins are required");
	}
	if (
		!Array.isArray(data.plannedFamilies) ||
		!data.plannedFamilies.length ||
		data.plannedFamilies.some(
			(family) => family !== "ipv4" && family !== "ipv6",
		)
	) {
		throw new Error("Explicit planned publication families are required");
	}
	if (
		data.wildcardServername !== undefined &&
		(typeof data.wildcardServername !== "string" ||
			!/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(data.wildcardServername))
	) {
		throw new Error("Wildcard resources require a concrete trusted SNI");
	}
	if (
		!data.policy ||
		typeof data.policy !== "object" ||
		Array.isArray(data.policy)
	) {
		throw new Error("Explicit reviewed serving policy is required");
	}
	const policy = data.policy as ServingPolicy;
	validateServingPolicy(policy);
	if (
		policy.claimTtlMs <
		2 * policy.roundBudgetMs + policy.maximumReceiptAgeMs
	) {
		throw new Error(
			"Protected lease must cover bounded DNS, TLS and promotion work",
		);
	}
	const gatewayAddresses = [...data.gatewayAddresses] as string[];
	const plannedFamilies = [
		...new Set(data.plannedFamilies),
	] as PublicationFamily[];
	servingIdentityKey(
		{
			hostname: "profile.example.invalid",
			servername: "profile.example.invalid",
			bindingId: "profile-validation",
			certificateResource: "profile-validation",
			storageKey: "profile-validation",
			storageGeneration: "profile-validation",
			publicationDigest: "profile-validation",
			expectedLeafSha256: "00".repeat(32),
			gatewayAddresses,
			requiredFamilies: [
				...new Set(
					gatewayAddresses.map((address) =>
						isIP(address) === 4 ? ("ipv4" as const) : ("ipv6" as const),
					),
				),
			],
		},
		policy,
	);
	return {
		gatewayAddresses,
		plannedFamilies,
		wildcardServername:
			typeof data.wildcardServername === "string"
				? data.wildcardServername
				: undefined,
		policy,
	};
}
