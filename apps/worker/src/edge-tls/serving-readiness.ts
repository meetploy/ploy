import { createHash } from "node:crypto";
import { isIP } from "node:net";

export const SERVING_PROTOCOLS = ["TLSv1.2", "TLSv1.3"] as const;
export type ServingProtocol = (typeof SERVING_PROTOCOLS)[number];

export interface ServingPolicy {
	version: string;
	minimumRounds: number;
	minimumSpanMs: number;
	maximumGapMs: number;
	roundBudgetMs: number;
	maximumReceiptAgeMs: number;
	maximumClockSkewMs: number;
	claimTtlMs: number;
	evidenceTtlMs: number;
}

/** Operator-configured Gateway addresses, never customer DNS or the edge-IP union. */
export interface GatewayServingIdentity {
	hostname: string;
	servername: string;
	bindingId: string;
	certificateResource: string;
	storageKey: string;
	storageGeneration: string;
	publicationDigest: string;
	expectedLeafSha256: string;
	gatewayAddresses: readonly string[];
	requiredFamilies: readonly ("ipv4" | "ipv6")[];
}

export interface ServingCell {
	address: string;
	requestedProtocol: ServingProtocol;
	actualProtocol: string | null;
	authorized: boolean;
	freshConnection: boolean;
	sessionReused: boolean;
	leafSha256: string | null;
	code: string | null;
}

export interface ServingRound {
	claim?: ServingRoundClaim;
	startedAtMs: number;
	completedAtMs: number;
	cells: readonly ServingCell[];
}

export function normalizeLeafFingerprint(value: string): string {
	const normalized = value.replace(/:/g, "").toLowerCase();
	if (!/^[a-f0-9]{64}$/.test(normalized)) {
		throw new Error("Invalid expected leaf fingerprint");
	}
	return normalized;
}

export function validateServingPolicy(policy: ServingPolicy): void {
	const numericFields = [
		"minimumRounds",
		"minimumSpanMs",
		"maximumGapMs",
		"roundBudgetMs",
		"maximumReceiptAgeMs",
		"maximumClockSkewMs",
		"claimTtlMs",
		"evidenceTtlMs",
	] as const;
	if (
		!policy ||
		typeof policy.version !== "string" ||
		!policy.version ||
		policy.version.length > 100
	) {
		throw new Error("Serving policy version is required");
	}
	for (const field of numericFields) {
		if (
			!Object.hasOwn(policy, field) ||
			typeof policy[field] !== "number" ||
			!Number.isSafeInteger(policy[field]) ||
			policy[field] <= 0
		) {
			throw new Error(`Invalid serving policy ${field}`);
		}
	}
	if (
		Object.keys(policy).some(
			(key) =>
				key !== "version" && !numericFields.some((field) => field === key),
		)
	) {
		throw new Error("Unknown serving policy field");
	}
	if (policy.minimumRounds < 2 || policy.maximumGapMs < policy.roundBudgetMs) {
		throw new Error("Serving policy requires spaced complete rounds");
	}
	if (policy.claimTtlMs < policy.roundBudgetMs + policy.maximumReceiptAgeMs) {
		throw new Error(
			"Serving claim does not cover the bounded round and promotion",
		);
	}
	if (
		policy.evidenceTtlMs <
		policy.minimumSpanMs + policy.maximumGapMs + policy.claimTtlMs
	) {
		throw new Error(
			"Serving evidence TTL is shorter than its observation window",
		);
	}
	if (
		policy.roundBudgetMs > 30_000 ||
		policy.claimTtlMs > 60_000 ||
		policy.evidenceTtlMs > 86_400_000
	) {
		throw new Error("Serving policy exceeds bounded resource limits");
	}
	if (
		policy.maximumClockSkewMs >
		Math.min(policy.roundBudgetMs, policy.maximumReceiptAgeMs)
	) {
		throw new Error(
			"Serving clock skew exceeds the bounded observation/receipt window",
		);
	}
}

export function servingIdentityKey(
	identity: GatewayServingIdentity,
	policy: ServingPolicy,
): string {
	validateServingPolicy(policy);
	if (
		!identity.hostname ||
		!identity.servername ||
		!identity.bindingId ||
		!identity.certificateResource ||
		!identity.storageKey ||
		!identity.storageGeneration ||
		!identity.publicationDigest
	) {
		throw new Error("Complete serving identity is required");
	}
	if (
		identity.servername.includes("*") ||
		identity.servername.includes(":") ||
		identity.servername.includes("/") ||
		isIP(identity.servername) !== 0
	) {
		throw new Error("Serving probes require a concrete SNI name");
	}
	if (
		!identity.gatewayAddresses.length ||
		identity.gatewayAddresses.some(
			(address) => !isIP(address) || address.includes("%"),
		)
	) {
		throw new Error("Explicit literal Gateway probe addresses are required");
	}
	if (
		new Set(identity.gatewayAddresses).size !== identity.gatewayAddresses.length
	) {
		throw new Error("Duplicate Gateway probe addresses");
	}
	if (
		!Array.isArray(identity.requiredFamilies) ||
		!identity.requiredFamilies.length ||
		identity.requiredFamilies.some(
			(family) => family !== "ipv4" && family !== "ipv6",
		) ||
		new Set(identity.requiredFamilies).size !== identity.requiredFamilies.length
	) {
		throw new Error("Independent required Gateway families must be declared");
	}
	const configuredFamilies = new Set(
		identity.gatewayAddresses.map((address) =>
			isIP(address) === 4 ? "ipv4" : "ipv6",
		),
	);
	if (
		identity.requiredFamilies.some(
			(family) => !configuredFamilies.has(family),
		) ||
		[...configuredFamilies].some(
			(family) => !identity.requiredFamilies.includes(family),
		)
	) {
		throw new Error(
			"Gateway targets do not cover the required family contract",
		);
	}
	const payload = {
		hostname: identity.hostname.toLowerCase(),
		bindingId: identity.bindingId,
		certificateResource: identity.certificateResource,
		storageKey: identity.storageKey,
		storageGeneration: identity.storageGeneration,
		publicationDigest: identity.publicationDigest,
		servername: identity.servername.toLowerCase(),
		expectedLeafSha256: normalizeLeafFingerprint(identity.expectedLeafSha256),
		gatewayAddresses: [...identity.gatewayAddresses].sort(),
		requiredFamilies: [...identity.requiredFamilies].sort(),
		protocols: SERVING_PROTOCOLS,
		policy: {
			version: policy.version,
			minimumRounds: policy.minimumRounds,
			minimumSpanMs: policy.minimumSpanMs,
			maximumGapMs: policy.maximumGapMs,
			roundBudgetMs: policy.roundBudgetMs,
			maximumReceiptAgeMs: policy.maximumReceiptAgeMs,
			maximumClockSkewMs: policy.maximumClockSkewMs,
			claimTtlMs: policy.claimTtlMs,
			evidenceTtlMs: policy.evidenceTtlMs,
		},
	};
	return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function isCompleteServingRound(
	identity: GatewayServingIdentity,
	policy: ServingPolicy,
	round: ServingRound,
): boolean {
	servingIdentityKey(identity, policy);
	if (
		!Number.isSafeInteger(round.startedAtMs) ||
		!Number.isSafeInteger(round.completedAtMs) ||
		round.completedAtMs < round.startedAtMs ||
		round.completedAtMs - round.startedAtMs > policy.roundBudgetMs
	) {
		return false;
	}
	const expected = new Set(
		identity.gatewayAddresses.flatMap((address) =>
			SERVING_PROTOCOLS.map((protocol) => `${address}|${protocol}`),
		),
	);
	if (round.cells.length !== expected.size) {
		return false;
	}
	const fingerprint = normalizeLeafFingerprint(identity.expectedLeafSha256);
	for (const cell of round.cells) {
		const key = `${cell.address}|${cell.requestedProtocol}`;
		if (
			!expected.delete(key) ||
			!cell.authorized ||
			!cell.freshConnection ||
			cell.sessionReused ||
			cell.actualProtocol !== cell.requestedProtocol ||
			cell.code !== null ||
			!cell.leafSha256
		) {
			return false;
		}
		try {
			if (normalizeLeafFingerprint(cell.leafSha256) !== fingerprint) {
				return false;
			}
		} catch {
			return false;
		}
	}
	return expected.size === 0;
}
export interface ServingRoundClaim {
	identityKey: string;
	roundId: string;
	ownerToken: string;
	fence: number;
	startedAtMs: number;
}
