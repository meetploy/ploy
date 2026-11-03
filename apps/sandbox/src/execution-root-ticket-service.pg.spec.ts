import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { pool } from "@meetploy/db";
import {
	executionRegistrationPublicTrust,
	executionSignedBytes,
} from "@meetploy/sandbox-core";
import { rootTransportProvisionEnvelopeHash } from "@meetploy/sandbox-core/root-provision";
import { openRootTransportTicket } from "@meetploy/sandbox-core/root-transport";

import { PrivateExecutionControllerService } from "./execution-controller-service.js";
import { executionLedgerStore as store } from "./execution-ledger-store.js";
import { createPrivateExecutionRootTicketService } from "./execution-root-ticket-service.js";
import {
	ownedPgFixture,
	type fixture,
} from "./testing/execution-controller.fixture.js";

import type { ExecutionGuestRpcRequest } from "./execution-guest-rpc.js";

const state = vi.hoisted(() => ({
	current: undefined as ReturnType<typeof fixture> | undefined,
	bundle: undefined as object | undefined,
}));
vi.mock("./boat-runtime.js", () => ({
	BoatRuntime: class {
		public readonly name = "boat";
		public get inspectState() {
			return state.current!.runtime.inspectState;
		}
		public get writeFile() {
			return state.current!.runtime.writeFile;
		}
		public get exec() {
			return state.current!.runtime.exec;
		}
	},
}));
vi.mock("./execution-controller-bundle.js", () => ({
	executionControllerBundleMaterial: (bundle: unknown) => {
		if (bundle !== state.bundle) {
			throw Error("unrecognized synthetic artifact");
		}
		return {
			...state.bundle,
			source: "SYNTHETIC PG Root fixture NOT artifact qualification",
		};
	},
}));
vi.mock("./execution-controller-service.js", async (original) => ({
	...(await original<{
		PrivateExecutionControllerService: typeof PrivateExecutionControllerService;
	}>()),
	loadControllerSigners: async () => await state.current!.options.loadSigners(),
}));
afterEach(() => {
	vi.restoreAllMocks();
});
function sha(bytes: Uint8Array) {
	return createHash("sha256").update(bytes).digest("hex");
}
async function pgFixture() {
	const bundle = Object.freeze({
		sha256: sha(
			Buffer.from("SYNTHETIC PG Root fixture NOT artifact qualification"),
		),
		bytes: 50,
	});
	state.bundle = bundle;
	const f = await ownedPgFixture(false, false, bundle.sha256);
	state.current = f;
	try {
		vi.spyOn(globalThis, "fetch").mockImplementation(f.options.transport);
		f.runtime.exec.mockImplementation(async () => {
			const input = JSON.parse(
				[...f.files.entries()].find(([path]) =>
					path.endsWith(".controller.json"),
				)![1],
			);
			return {
				exitCode: 0,
				stderr: "",
				stdout: JSON.stringify({
					...input.assignment,
					challenge: input.challenge,
					state: "controller-ready",
					rootBootId: randomUUID(),
					controllerInstanceId: randomUUID(),
					pid: 123,
					processStart: "1234",
					observedAt: Date.now(),
					noAgent: true,
					runtimeCapabilities: {
						bootstrapPinned: false,
						executionControl: false,
						snapshot: false,
						restore: false,
						hostedRecovery: false,
					},
				}),
			};
		});
		const operator = { operatorOrigin: "https://ploy.invalid" };
		await new PrivateExecutionControllerService({
			...f.options,
			store,
			bundledController: { bundle, operatorConfiguration: operator },
		}).install(f.scope, f.attemptId);
		const pair = generateKeyPairSync("x25519"),
			der = pair.publicKey.export({ type: "spki", format: "der" });
		let lostAck = false,
			pending = false,
			terminate = false,
			terminated = false;
		let receipt:
			| {
					state: "committed";
					provisionId: string;
					envelopeHash: string;
					ticketHash: string;
			  }
			| undefined;
		const requests: ExecutionGuestRpcRequest[] = [];
		f.runtime.exec.mockClear();
		f.runtime.inspectState.mockClear();
		f.runtime.writeFile.mockClear();
		f.runtime.exec.mockImplementation(async () => {
			const request = JSON.parse(
				[...f.files.entries()]
					.filter(([path]) => path.endsWith(".recipient.json"))
					.at(-1)![1],
			) as ExecutionGuestRpcRequest;
			requests.push(request);
			let result: unknown;
			if (request.operation === "observe") {
				result = {
					state: "observed",
					observation: {
						version: 1,
						authorityClass: "root-recipient-observation",
						challenge: request.payload.recipientChallenge,
						target: request.target,
						rootProcess: { pid: 123, startTicks: "1234" },
						recipient: {
							algorithm: "X25519",
							publicKeySpki: der.toString("base64url"),
							publicKeySha256: sha(der),
							provisionId: "synthetic-PG-original-provision",
						},
						observedAt: Date.now(),
					},
				};
			} else if (request.operation === "provision") {
				const { envelope, evidence, ready } = request.payload,
					bytes = openRootTransportTicket(
						envelope,
						envelope.context,
						evidence,
						ready,
						executionRegistrationPublicTrust(f.issuer),
						pair.privateKey,
						Date.now(),
					);
				try {
					receipt = {
						state: "committed",
						provisionId: envelope.context.provisionId,
						envelopeHash: rootTransportProvisionEnvelopeHash(envelope),
						ticketHash: sha(bytes),
					};
				} finally {
					bytes.fill(0);
				}
				if (terminate) {
					const rows = await pool.query<{ pid: number }>(
						"SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted AND pid<>pg_backend_pid()",
					);
					expect(rows.rows).toHaveLength(1);
					const killed = await pool.query<{ terminated: boolean }>(
						"SELECT pg_terminate_backend($1) AS terminated",
						[rows.rows[0].pid],
					);
					terminated = killed.rows[0].terminated;
				}
				if (lostAck) {
					throw Error("SYNTHETIC lost caller ACK; NOT Root completion proof");
				}
				result = { state: "committed", receipt };
			} else {
				result = pending
					? { state: "pending", provisionId: "synthetic-PG-original-provision" }
					: { state: "committed", receipt };
			}
			return {
				exitCode: 0,
				stderr: "",
				stdout: executionSignedBytes({
					version: 1,
					authorityClass: "root-transport-response",
					operation: request.operation,
					target: request.target,
					challenge: request.challenge,
					issuedAt: request.issuedAt,
					expiresAt: request.expiresAt,
					result,
				}).toString("utf8"),
			};
		});
		const service = createPrivateExecutionRootTicketService(bundle, operator);
		return {
			...f,
			bundle,
			operator,
			service,
			requests,
			loseAck: () => {
				lostAck = true;
			},
			pending: () => {
				pending = true;
			},
			terminate: () => {
				terminate = true;
			},
			terminated: () => terminated,
		};
	} catch (error) {
		await f.cleanup();
		throw error;
	}
}
describe.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"ACTUAL owned PG server constructor/CAS/holds; Source+SDK+artifact SYNTHETIC, NOT provider or Root completion proof",
	() => {
		it("durably commits actual rows with OWN full cryptographic ticket pins and no secret persistence", async () => {
			const f = await pgFixture();
			try {
				const value = await f.service.provision(f.scope, f.attemptId);
				expect(value.state).toBe("committed");
				expect(
					(await store.attempt(f.scope, f.attemptId))?.journal.rootTransport,
				).toEqual(value);
				expect((await store.allocation(f.scope))?.status).toBe("open");
				expect(f.requests.map((r) => r.operation)).toEqual([
					"observe",
					"provision",
				]);
				const row = await pool.query<{ journal: string }>(
					"SELECT journal::text AS journal FROM execution_attempt WHERE id=$1",
					[f.attemptId],
				);
				expect(row.rows[0].journal).not.toMatch(/PRIVATE KEY|Root-Transport /);
			} finally {
				await f.cleanup();
			}
		});
		it("lost ACK holds actual prepared provenance until explicit SAME-RAM historical read; never resends", async () => {
			const f = await pgFixture();
			try {
				f.loseAck();
				await expect(
					f.service.provision(f.scope, f.attemptId),
				).rejects.toThrow();
				expect(
					(await store.attempt(f.scope, f.attemptId))?.journal.rootTransport
						?.state,
				).toBe("unknown");
				expect((await store.allocation(f.scope))?.status).toBe("held");
				await expect(
					f.service.provision(f.scope, f.attemptId),
				).rejects.toThrow();
				const value = await f.service.readCompleted(f.scope, f.attemptId);
				expect(value.state).toBe("committed");
				expect(f.requests.map((r) => r.operation)).toEqual([
					"observe",
					"provision",
					"read-completed",
				]);
				expect((await store.allocation(f.scope))?.status).toBe("open");
			} finally {
				await f.cleanup();
			}
		});
		it("actual DB metadata never recreates another factory's opaque RAM owner", async () => {
			const f = await pgFixture();
			try {
				f.loseAck();
				await expect(
					f.service.provision(f.scope, f.attemptId),
				).rejects.toThrow();
				const cold = createPrivateExecutionRootTicketService(
					f.bundle,
					f.operator,
				);
				await expect(
					cold.readCompleted(f.scope, f.attemptId),
				).rejects.toThrow();
				await expect(cold.provision(f.scope, f.attemptId)).rejects.toThrow();
				expect((await store.allocation(f.scope))?.status).toBe("held");
				expect(f.requests).toHaveLength(2);
			} finally {
				await f.cleanup();
			}
		});
		it("ACTUAL positively asserted lock termination after prepared SQL commit cannot publish or substitute a new intent", async () => {
			const f = await pgFixture();
			try {
				f.terminate();
				await expect(
					f.service.provision(f.scope, f.attemptId),
				).rejects.toThrow();
				expect(f.terminated()).toBe(true);
				const row = await store.attempt(f.scope, f.attemptId);
				expect(["prepared", "unknown"]).toContain(
					row?.journal.rootTransport?.state,
				);
				expect((await store.allocation(f.scope))?.status).toBe("held");
				await expect(
					f.service.provision(f.scope, f.attemptId),
				).rejects.toThrow();
				expect(f.requests.map((r) => r.operation)).toEqual([
					"observe",
					"provision",
				]);
			} finally {
				await f.cleanup();
			}
		});
		it("current actual issuer revocation after an SDK await denies every later SDK method", async () => {
			const f = await pgFixture();
			try {
				f.runtime.inspectState.mockImplementationOnce(async () => {
					await pool.query(
						"UPDATE trusted_backend_issuer SET status='revoked' WHERE id=$1",
						[f.issuer.id],
					);
					return "running";
				});
				await expect(
					f.service.provision(f.scope, f.attemptId),
				).rejects.toThrow();
				expect(f.runtime.writeFile).not.toHaveBeenCalled();
				expect(f.requests).toHaveLength(0);
				expect((await store.allocation(f.scope))?.status).toBe("held");
			} finally {
				await f.cleanup();
			}
		});
		it("pending explicit read keeps the original ACTUAL unknown prepared hold, never lazy provision", async () => {
			const f = await pgFixture();
			try {
				f.loseAck();
				await expect(
					f.service.provision(f.scope, f.attemptId),
				).rejects.toThrow();
				f.pending();
				await expect(
					f.service.readCompleted(f.scope, f.attemptId),
				).rejects.toThrow();
				expect(
					(await store.attempt(f.scope, f.attemptId))?.journal.rootTransport
						?.state,
				).toBe("unknown");
				expect((await store.allocation(f.scope))?.status).toBe("held");
				expect(f.requests.map((r) => r.operation)).toEqual([
					"observe",
					"provision",
					"read-completed",
				]);
			} finally {
				await f.cleanup();
			}
		});
	},
);
it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
	"ACTUAL final committed SQL survives positively asserted unlock loss but needs explicit SAME-RAM historical confirmation, never metadata-only activation",
	async () => {
		const f = await pgFixture();
		let terminated = false;
		try {
			const update = store.updateAttempt;
			vi.spyOn(store, "updateAttempt").mockImplementation(async (...args) => {
				await update(...args);
				if (args[2].journal.rootTransport?.state === "committed") {
					const rows = await pool.query<{ pid: number }>(
						"SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted AND pid<>pg_backend_pid()",
					);
					expect(rows.rows).toHaveLength(1);
					const result = await pool.query<{ terminated: boolean }>(
						"SELECT pg_terminate_backend($1) AS terminated",
						[rows.rows[0].pid],
					);
					terminated = result.rows[0].terminated;
				}
			});
			await expect(f.service.provision(f.scope, f.attemptId)).rejects.toThrow();
			expect(terminated).toBe(true);
			const before = (await store.attempt(f.scope, f.attemptId))!;
			expect(before.journal.rootTransport?.state).toBe("committed");
			const value = await f.service.readCompleted(f.scope, f.attemptId);
			expect(value.state).toBe("committed");
			expect(await store.attempt(f.scope, f.attemptId)).toEqual(before);
			expect(f.requests.map((r) => r.operation)).toEqual([
				"observe",
				"provision",
				"read-completed",
			]);
		} finally {
			await f.cleanup();
		}
	},
);
