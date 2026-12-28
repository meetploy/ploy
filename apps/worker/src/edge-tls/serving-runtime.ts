import { createHash } from "node:crypto";
import { isIP } from "node:net";

import { redisClient } from "@meetploy/cache";
import { and, eq, isNull, sql, tables } from "@meetploy/db";

import { PRIMARY_MAP_ENTRY_ID } from "./certificate.js";
import { ServingEvidenceStore } from "./serving-evidence.js";
import {
	beginServingFamilyObservation,
	completeServingFamilyObservation,
} from "./serving-family-interlock.js";
import { readPlannedServingPublication } from "./serving-planned-publication.js";
import { probeServingRound } from "./serving-probe.js";
import {
	mutateServingEvidence,
	promoteWithServingFence,
	withServingObservationLease,
} from "./serving-promotion.js";
import { PublicationAttempt } from "./serving-publication-attempt.js";
import {
	observeServingPublication,
	queryPublicationDns,
} from "./serving-publication.js";

import type { EdgeTlsConfig } from "./config.js";
import type { EdgeTlsGcp } from "./gcp.js";
import type { ServingEvidenceRedis } from "./serving-evidence.js";
import type { ServingPromotionTransaction } from "./serving-promotion.js";
import type {
	PublicationQuery,
	PublicationSnapshot,
} from "./serving-publication.js";
import type { GatewayServingIdentity } from "./serving-readiness.js";

export interface ServingVerificationContext {
	hostname: string;
	bindingId: string;
	certificateResource: string;
	storageKey: string;
	storageGeneration: string;
	expectedLeafSha256: string | null;
	mapActive: boolean;
	resetEvidence: boolean;
	ownerOrganizationId?: string;
}
export interface ServingVerificationResult {
	ready: boolean;
	reset: boolean;
}
export type ServingVerifier = (
	context: ServingVerificationContext,
	promote: (transaction: ServingPromotionTransaction) => Promise<boolean>,
) => Promise<ServingVerificationResult>;
export interface ServingRuntimeDependencies {
	redis?: ServingEvidenceRedis;
	query?: PublicationQuery;
	readPlan?: typeof readPlannedServingPublication;
	probe?: typeof probeServingRound;
}
const RESET: ServingVerificationResult = { ready: false, reset: true };
const PENDING: ServingVerificationResult = { ready: false, reset: false };
const READY: ServingVerificationResult = { ready: true, reset: false };
const IPV6_HISTORY = `local old = redis.call('PTTL', KEYS[1]); if ARGV[1] == 'persistent' then redis.call('SET', KEYS[1], '1'); elseif old ~= -1 then local ttl = tonumber(ARGV[1]); if ttl > 0 then redis.call('PSETEX', KEYS[1], math.max(ttl, old), '1') end end; return redis.call('EXISTS', KEYS[1])`;

/** Only this server-owned adapter selects publication families and trusted Gateway endpoints. */
export function createServingVerifier(
	config: EdgeTlsConfig,
	gcp: EdgeTlsGcp,
	dependencies: ServingRuntimeDependencies = {},
): ServingVerifier {
	return async (input, promote) => {
		const context = Object.freeze({ ...input });
		const profile = config.servingProfile;
		if (!profile) {
			return RESET;
		}
		const servername = context.hostname.startsWith("*.")
			? profile.wildcardServername
			: context.hostname;
		const expectedLeafSha256 = context.expectedLeafSha256;
		if (!servername || !expectedLeafSha256) {
			return RESET;
		}
		const client = dependencies.redis ?? redisClient;
		const store = new ServingEvidenceStore(client, profile.policy);
		const scope = { hostname: context.hostname, bindingId: context.bindingId };
		try {
			return (
				(await withServingObservationLease(
					scope,
					profile.policy,
					async (lease) => {
						const mutate = async <T>(
							operation: (
								transaction: ServingPromotionTransaction,
							) => Promise<T>,
						) => await mutateServingEvidence(lease, profile.policy, operation);
						const invalidate = async () =>
							await mutate(
								async () => await store.invalidate(scope, lease.ownerToken),
							);
						const matchesVersion = and(
							eq(tables.edgeCertificate.hostname, context.hostname),
							eq(tables.edgeCertificate.storageKey, context.storageKey),
							eq(
								tables.edgeCertificate.storageGeneration,
								context.storageGeneration,
							),
							eq(tables.edgeCertificate.fingerprintSha256, expectedLeafSha256),
							isNull(tables.edgeCertificate.removalRequestedAt),
						);
						// Durable before any Redis/probe activity: an unacknowledged round cannot inherit an older pass chain.
						const prior = await mutate(async (transaction) => {
							const row = await transaction.query.edgeCertificate.findFirst({
								where: {
									hostname: { eq: context.hostname },
									storageKey: { eq: context.storageKey },
									storageGeneration: { eq: context.storageGeneration },
									fingerprintSha256: { eq: expectedLeafSha256 },
									removalRequestedAt: { isNull: true },
								},
								columns: { lastError: true },
							});
							if (!row) {
								return null;
							}
							const changed = await transaction
								.update(tables.edgeCertificate)
								.set({ lastError: "SERVING_PROOF_ROUND_INCOMPLETE" })
								.where(matchesVersion)
								.returning({ id: tables.edgeCertificate.id });
							return changed.length === 1
								? { reset: needsServingReset(row.lastError) }
								: null;
						});
						if (!prior) {
							return RESET;
						}
						const outcome =
							await (async (): Promise<ServingVerificationResult> => {
								try {
									if (context.resetEvidence || prior.reset) {
										await invalidate();
									}
									if (!context.mapActive) {
										return (await invalidate()) === true ? PENDING : RESET;
									}
									const readSnapshot = async () => {
										if (
											!(await beginServingFamilyObservation(
												context.hostname,
												lease,
												profile.policy,
											))
										) {
											return null;
										}
										const attempt = new PublicationAttempt();
										if (profile.plannedFamilies.includes("ipv6")) {
											attempt.requireIpv6();
										}
										let snapshot: PublicationSnapshot | undefined;
										let durableV6: boolean | null = null;
										try {
											const plan = await attempt.run(
												async (operation) =>
													await (
														dependencies.readPlan ??
														readPlannedServingPublication
													)(
														servername,
														profile.plannedFamilies,
														profile.policy.evidenceTtlMs,
														context.ownerOrganizationId,
														operation,
													),
											);
											if (plan.families.includes("ipv6") || plan.proxied) {
												attempt.requireIpv6();
											}
											snapshot = await observeServingPublication(
												servername,
												config.dnsResolvers,
												plan,
												AbortSignal.timeout(profile.policy.roundBudgetMs),
												async (resolver, name, type, signal) =>
													await attempt.run(
														async (operation) =>
															await (dependencies.query ?? queryPublicationDns)(
																resolver,
																name,
																type,
																signal,
																operation,
															),
													),
											);
										} finally {
											// Completing bookkeeping never makes an unknown publication a successful round.
											if (attempt.closed) {
												durableV6 = await completeServingFamilyObservation(
													context.hostname,
													lease,
													profile.policy,
													attempt,
												);
											}
											if (!attempt.closed || durableV6 === true) {
												await mutate(
													async () =>
														await client.eval(
															IPV6_HISTORY,
															1,
															servingIpv6HistoryKey(context.hostname),
															"persistent",
														),
												);
											}
										}

										if (
											!snapshot ||
											snapshot.status !== "validated" ||
											durableV6 === null
										) {
											return null;
										}
										const cachedV6 = await mutate(
											async () =>
												await client.eval(
													IPV6_HISTORY,
													1,
													servingIpv6HistoryKey(context.hostname),
													durableV6
														? "persistent"
														: (snapshot.ipv6RetentionMs ?? "persistent"),
												),
										);

										if (
											cachedV6 === null ||
											!snapshot.addresses.every((address) =>
												config.edgeIps.has(address),
											)
										) {
											return null;
										}
										if (cachedV6 !== 0 && cachedV6 !== 1) {
											throw new Error("Unknown cached IPv6 publication state");
										}
										const families = [
											...new Set([
												...snapshot.families,
												...(durableV6 || cachedV6 === 1
													? ["ipv6" as const]
													: []),
											]),
										].sort();
										return {
											...snapshot,
											families,
											digest: createHash("sha256")
												.update(
													JSON.stringify([
														snapshot.digest,
														families,
														config.gcpProject,
														config.certificateMap,
														config.storageBucket,
														context.ownerOrganizationId ?? null,
													]),
												)
												.digest("hex"),
										};
									};
									const snapshot = await readSnapshot();
									if (!snapshot || snapshot.expiresAtMs <= Date.now()) {
										await invalidate();
										return RESET;
									}
									const identity: GatewayServingIdentity = {
										...context,
										servername,
										publicationDigest: snapshot.digest,
										expectedLeafSha256,
										gatewayAddresses: profile.gatewayAddresses.filter(
											(address) =>
												snapshot.families.includes(
													isIP(address) === 4 ? "ipv4" : "ipv6",
												),
										),
										requiredFamilies: snapshot.families,
									};
									const claim = await mutate(
										async () => await store.begin(identity, lease.ownerToken),
									);
									if (!claim) {
										return RESET;
									}
									const round = await (dependencies.probe ?? probeServingRound)(
										identity,
										profile.policy,
										undefined,
										claim,
									);

									const receipt = await mutate(
										async () => await store.complete(identity, claim, round),
									);

									if (!receipt) {
										return RESET;
									}
									if (!receipt.ready) {
										return PENDING;
									}
									const current = await readSnapshot();
									if (
										!current ||
										current.digest !== snapshot.digest ||
										current.expiresAtMs <= Date.now() ||
										snapshot.expiresAtMs <= Date.now()
									) {
										await invalidate();
										return RESET;
									}
									const [objects, entries] = await Promise.all([
										gcp.listObjects(config.storageBucket, context.storageKey),
										gcp.listMapEntries(),
									]);
									if (
										!objects.some(
											(object) =>
												object.name === context.storageKey &&
												object.generation === context.storageGeneration,
										) ||
										!entries.some(
											(entry) =>
												entry.id === context.certificateResource &&
												entry.hostname === context.hostname &&
												entry.state === "ACTIVE" &&
												entry.certificateIds.includes(
													context.certificateResource,
												),
										) ||
										(context.hostname === `*.${config.platformDomain}` &&
											!entries.some(
												(entry) =>
													entry.id === PRIMARY_MAP_ENTRY_ID &&
													entry.hostname === null &&
													entry.state === "ACTIVE" &&
													entry.certificateIds.includes(
														context.certificateResource,
													),
											))
									) {
										await invalidate();
										return RESET;
									}
									const deadline =
										Math.min(snapshot.expiresAtMs, current.expiresAtMs) -
										profile.policy.maximumClockSkewMs;
									const ready = await promoteWithServingFence(
										identity,
										profile.policy,
										lease,
										receipt,
										store,
										async (transaction) => {
											const currentDns = await transaction.execute<{
												fresh: boolean;
											}>(
												sql`select clock_timestamp() < to_timestamp(${deadline}::double precision / 1000) as fresh`,
											);
											if (!currentDns.rows[0]?.fresh) {
												return false;
											}
											return await promote(transaction);
										},
									);
									return ready ? READY : PENDING;
								} catch {
									try {
										await invalidate();
									} catch {
										/* The durable incomplete marker survives uncertain stores. */
									}
									return RESET;
								}
							})();
						if (!outcome.ready && !outcome.reset) {
							const completed = await mutate(
								async (transaction) =>
									await transaction
										.update(tables.edgeCertificate)
										.set({
											lastError: context.mapActive
												? "SERVING_STABILITY_PENDING"
												: null,
										})
										.where(
											and(
												matchesVersion,
												eq(
													tables.edgeCertificate.lastError,
													"SERVING_PROOF_ROUND_INCOMPLETE",
												),
											),
										)
										.returning({ id: tables.edgeCertificate.id }),
							);
							if (!completed?.length) {
								return RESET;
							}
						}
						return outcome;
					},
				)) ?? PENDING
			);
		} catch {
			return RESET;
		}
	};
}
export function servingIpv6HistoryKey(hostname: string): string {
	return `worker:edge-tls:publication-v6:${createHash("sha256").update(hostname.toLowerCase()).digest("hex")}`;
}
export function needsServingReset(error: string | null | undefined): boolean {
	return (
		!!error &&
		error !== "SERVING_STABILITY_PENDING" &&
		error !== "SERVING_CACHE_INVALIDATION_PENDING"
	);
}
