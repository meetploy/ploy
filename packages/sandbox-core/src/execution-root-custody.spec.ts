import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import { executionAttemptJournalSchema } from "./execution-ledger.js";
import {
	assertRootTransportTransition,
	executionRootTransportJournalSchema,
	rootTransportHoldsAllocation,
} from "./execution-root-custody.js";
import { rootTransportFixture } from "./testing/execution-root-transport.fixture.js";

function fixture() {
	const { context } = rootTransportFixture(),
		h = "a".repeat(64);
	const common = {
		schemaVersion: 1 as const,
		intentId: "PUBLIC-SYNTHETIC-custody",
		ownerBootId: randomUUID(),
		provider: "boat" as const,
		providerHandle: "PUBLIC-provider-handle",
		target: context.target,
		controllerInstallRequestHash: h,
		protectedBootstrapSha256: h,
		initialIssuerHash: h,
		recipientChallengeHash: h,
		initialSourceProofHash: h,
		initialSourceNotAfter: 2400,
		createdAt: 1000,
		deliveryExpiresAt: 2400,
		readExpiresAt: context.target.originalExecutionExpiresAt,
	};
	const observing = executionRootTransportJournalSchema.parse({
		...common,
		state: "observing",
	});
	const prepared = executionRootTransportJournalSchema.parse({
		...common,
		state: "prepared",
		prepared: {
			context,
			rootObservedAt: 2000,
			observationHash: h,
			recipientEvidenceHash: h,
			envelopeHash: h,
			grantSha256: h,
			ticketHash: h,
			preparedAt: 2200,
		},
	});
	if (prepared.state !== "prepared") {
		throw Error("fixture");
	}
	const committed = executionRootTransportJournalSchema.parse({
		...prepared,
		state: "committed",
		receipt: {
			state: "committed",
			provisionId: context.provisionId,
			envelopeHash: h,
			ticketHash: h,
		},
		receiptObservedAt: 2500,
	});
	if (committed.state !== "committed") {
		throw Error("fixture");
	}
	return { common, observing, prepared, committed };
}
function custodyTests() {
	it("is bounded metadata, not RAM ownership or permission; only original observing metadata inserts", () => {
		const f = fixture();
		expect(() =>
			assertRootTransportTransition(undefined, undefined),
		).not.toThrow();
		expect(() =>
			assertRootTransportTransition(undefined, f.observing),
		).not.toThrow();
		for (const value of [
			f.prepared,
			f.committed,
			{ ...f.observing, state: "unknown" } as const,
		]) {
			expect(() => assertRootTransportTransition(undefined, value)).toThrow(
				"EXECUTION_ROOT_TRANSPORT_CUSTODY_CONFLICT",
			);
		}
	});
	it("holds observing/prepared/unknown but not absent/committed metadata", () => {
		const f = fixture();
		expect(rootTransportHoldsAllocation(undefined)).toBe(false);
		for (const value of [
			f.observing,
			f.prepared,
			{ ...f.prepared, state: "unknown" } as const,
		]) {
			expect(rootTransportHoldsAllocation(value)).toBe(true);
		}
		expect(rootTransportHoldsAllocation(f.committed)).toBe(false);
	});
	it("retains exactly one forward intent and immutable committed history", () => {
		const f = fixture();
		expect(() =>
			assertRootTransportTransition(f.observing, f.prepared),
		).not.toThrow();
		expect(() =>
			assertRootTransportTransition(f.prepared, f.committed),
		).not.toThrow();
		expect(() =>
			assertRootTransportTransition(f.committed, f.committed),
		).not.toThrow();
		for (const value of [undefined, f.observing, f.prepared]) {
			expect(() => assertRootTransportTransition(f.committed, value)).toThrow();
		}
	});
	it("unknown observing metadata never acquires prepared provenance or another intent", () => {
		const f = fixture(),
			unknown = { ...f.observing, state: "unknown" } as const;
		expect(() =>
			assertRootTransportTransition(f.observing, unknown),
		).not.toThrow();
		expect(() => assertRootTransportTransition(unknown, unknown)).not.toThrow();
		for (const value of [
			f.prepared,
			f.observing,
			f.committed,
			{ ...f.prepared, state: "unknown" } as const,
		]) {
			expect(() => assertRootTransportTransition(unknown, value)).toThrow();
		}
	});
	it("prepared unknown can record only original receipt pins; metadata alone proves no actual receipt", () => {
		const f = fixture(),
			unknown = { ...f.prepared, state: "unknown" } as const;
		expect(() =>
			assertRootTransportTransition(f.prepared, unknown),
		).not.toThrow();
		expect(() =>
			assertRootTransportTransition(unknown, f.committed),
		).not.toThrow();
		expect(() => assertRootTransportTransition(unknown, f.prepared)).toThrow();
		expect(() =>
			assertRootTransportTransition(unknown, {
				...f.committed,
				prepared: { ...f.prepared.prepared, grantSha256: "b".repeat(64) },
			}),
		).toThrow();
	});
	it.each([
		"intentId",
		"ownerBootId",
		"providerHandle",
		"controllerInstallRequestHash",
		"protectedBootstrapSha256",
		"initialIssuerHash",
		"recipientChallengeHash",
		"initialSourceProofHash",
	])("never repins original %s", (field) => {
		const f = fixture(),
			value =
				field === "ownerBootId"
					? randomUUID()
					: field.endsWith("Hash") || field.endsWith("Sha256")
						? "b".repeat(64)
						: "different";
		expect(() =>
			assertRootTransportTransition(f.observing, {
				...f.observing,
				[field]: value,
			}),
		).toThrow();
	});
	it.each(["rawTicket", "sourceBody", "signer", "callback", "context"])(
		"rejects hidden private/extra %s",
		(field) => {
			const f = fixture();
			expect(() =>
				executionRootTransportJournalSchema.parse({
					...f.observing,
					[field]: "PRIVATE_SENTINEL",
				}),
			).toThrow();
		},
	);
	it("separates delivery expiry from positive historical receipt observation without renewing read expiry", () => {
		const f = fixture();
		expect(f.committed.state).toBe("committed");
		expect(() =>
			executionRootTransportJournalSchema.parse(f.committed),
		).not.toThrow();
		expect(() =>
			executionRootTransportJournalSchema.parse({
				...f.committed,
				receiptObservedAt: f.common.readExpiresAt,
			}),
		).toThrow();
		expect(() =>
			executionRootTransportJournalSchema.parse({
				...f.observing,
				readExpiresAt: f.common.readExpiresAt + 1,
			}),
		).toThrow();
		expect(() =>
			executionRootTransportJournalSchema.parse({
				...f.observing,
				deliveryExpiresAt: f.common.initialSourceNotAfter + 1,
			}),
		).toThrow();
		expect(() =>
			executionRootTransportJournalSchema.parse({
				...f.observing,
				deliveryExpiresAt: f.common.createdAt + 30001,
			}),
		).toThrow();
	});
	it("binds prepared target/Root lifetime and exact receipt ID/envelope/ticket pins", () => {
		const f = fixture();
		expect(() =>
			executionRootTransportJournalSchema.parse({
				...f.prepared,
				prepared: {
					...f.prepared.prepared,
					context: {
						...f.prepared.prepared.context,
						target: { ...f.common.target, bootId: "other" },
					},
				},
			}),
		).toThrow();
		expect(() =>
			executionRootTransportJournalSchema.parse({
				...f.prepared,
				prepared: {
					...f.prepared.prepared,
					preparedAt: f.common.deliveryExpiresAt,
				},
			}),
		).toThrow();
		if (f.committed.state !== "committed") {
			throw Error("fixture");
		}
		for (const field of ["provisionId", "envelopeHash", "ticketHash"]) {
			expect(() =>
				executionRootTransportJournalSchema.parse({
					...f.committed,
					receipt: { ...f.committed.receipt, [field]: "b".repeat(64) },
				}),
			).toThrow();
		}
	});
	it("persists the NEW optional strict member without widening stage slots or backfilling legacy metadata", () => {
		const old = { schemaVersion: 2, slots: {}, chunks: [] };
		expect(executionAttemptJournalSchema.parse(old)).not.toHaveProperty(
			"rootTransport",
		);
		expect(
			executionAttemptJournalSchema.parse({
				...old,
				rootTransport: fixture().observing,
			}),
		).toHaveProperty("rootTransport.state", "observing");
		expect(() =>
			executionAttemptJournalSchema.parse({
				...old,
				slots: {
					"root-transport": {
						state: "intent",
						requestHash: "a".repeat(64),
						idempotencyKey: "fake",
					},
				},
			}),
		).toThrow();
	});
}
describe(
	"frozen A strict rootTransport storage contract, NOT a producer or Root authority",
	custodyTests,
);
