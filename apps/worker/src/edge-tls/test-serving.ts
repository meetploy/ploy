import type {
	GatewayServingIdentity,
	ServingCell,
	ServingPolicy,
} from "./serving-readiness.js";

/** Synthetic unit-test timings only, not production defaults. */
export const testPolicy: ServingPolicy = {
	version: "synthetic-test-policy",
	minimumRounds: 3,
	minimumSpanMs: 50,
	maximumGapMs: 100,
	roundBudgetMs: 20,
	maximumReceiptAgeMs: 10,
	maximumClockSkewMs: 5,
	claimTtlMs: 40,
	evidenceTtlMs: 1000,
};

export const testIdentity: GatewayServingIdentity = {
	hostname: "canary.probe.example.test",
	servername: "canary.probe.example.test",
	bindingId: "synthetic-binding",
	certificateResource: "synthetic-resource",
	storageKey: "synthetic.crt",
	storageGeneration: "1",
	publicationDigest: "synthetic-validated-publication",
	expectedLeafSha256: "aa".repeat(32),
	gatewayAddresses: ["192.0.2.1", "2001:db8::1"],
	requiredFamilies: ["ipv4", "ipv6"],
};

export function passingCells(
	identity: GatewayServingIdentity = testIdentity,
): ServingCell[] {
	return identity.gatewayAddresses.flatMap((address) =>
		(["TLSv1.2", "TLSv1.3"] as const).map((protocol) => ({
			address,
			requestedProtocol: protocol,
			actualProtocol: protocol,
			authorized: true,
			freshConnection: true,
			sessionReused: false,
			leafSha256: identity.expectedLeafSha256,
			code: null,
		})),
	);
}
