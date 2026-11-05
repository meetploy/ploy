import {
	createHash,
	generateKeyPairSync,
	randomBytes,
	randomUUID,
} from "node:crypto";
import { performance } from "node:perf_hooks";

import { describe, expect, it, vi } from "vitest";

import {
	executionCanonicalHash,
	executionRegistrationPublicTrust,
	executionSignedBytes,
} from "@meetploy/sandbox-core";
import {
	rootTransportProvisionEnvelopeHash,
	signPlatformRootTransportProvisionGrant,
} from "@meetploy/sandbox-core/root-provision";
import {
	rootRecipientEvidenceHash,
	rootRecipientObservationHash,
	sealRootTransportTicket,
	signPlatformRootRecipientEvidence,
} from "@meetploy/sandbox-core/root-transport";

import { PrivateExecutionControllerService } from "./execution-controller-service.js";
import { PrivateBoatRecipientRuntime } from "./execution-recipient-runtime.js";
import { fixture } from "./testing/execution-controller.fixture.js";

import type {
	ExecutionGuestRpcRequest,
	ExecutionGuestRpcResponse,
} from "./execution-guest-rpc.js";

const artifact = vi.hoisted(() => ({
	bundle: undefined as object | undefined,
	source: "PUBLIC SYNTHETIC not an approved Root program",
}));
vi.mock("./execution-controller-bundle.js", () => ({
	executionControllerBundleMaterial: (bundle: object) => {
		if (bundle !== artifact.bundle) {
			throw Error("EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE");
		}
		return { ...bundle, source: artifact.source };
	},
}));
function digest(value: Buffer) {
	return createHash("sha256").update(value).digest("hex");
}
async function recipientFixture() {
	const f = fixture();
	const bundle = Object.freeze({
		sha256: digest(Buffer.from(artifact.source)),
		bytes: Buffer.byteLength(artifact.source),
	});
	artifact.bundle = bundle;
	f.attempt().binding.platformControllerSha256 = bundle.sha256;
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
	const operatorConfiguration = { operatorOrigin: "https://ploy.invalid" };
	const ready = await new PrivateExecutionControllerService({
		...f.options,
		bundledController: { bundle, operatorConfiguration },
	}).install(f.scope, "attempt");
	const bootstrap = {
		trust: executionRegistrationPublicTrust(f.issuer),
		...operatorConfiguration,
	};
	const spki = generateKeyPairSync("x25519")
		.publicKey.export({ type: "spki", format: "der" })
		.toString("base64url");

	const recipientChallenge = randomBytes(32).toString("base64url"),
		provisionId = "PUBLIC-SYNTHETIC-provision";
	let observation: ReturnType<typeof fakeObservation> | undefined;
	function fakeObservation(request: ExecutionGuestRpcRequest) {
		return {
			version: 1 as const,
			authorityClass: "root-recipient-observation" as const,
			challenge: recipientChallenge,
			target: request.target,
			rootProcess: { pid: 123, startTicks: "1234" },
			recipient: {
				algorithm: "X25519" as const,
				publicKeySpki: spki,
				publicKeySha256: digest(Buffer.from(createPublicSpkiDer(spki))),
				provisionId,
			},
			observedAt: Date.now(),
		};
	}
	let expected = {
		provisionId,
		envelopeHash: "a".repeat(64),
		ticketHash: "b".repeat(64),
	};
	let mode = "committed";
	const requests: ExecutionGuestRpcRequest[] = [];
	let patch: ((reply: ExecutionGuestRpcResponse) => unknown) | undefined;
	f.runtime.inspectState.mockClear();
	f.runtime.writeFile.mockClear();
	f.runtime.exec.mockClear();
	f.runtime.exec.mockImplementation(async (_handle, command) => {
		expect(command).toMatch(
			/^\/usr\/bin\/sudo -n \/usr\/bin\/env -i PATH=\/usr\/local\/bin:\/usr\/bin:\/bin node \/run\/ploy\/execution-controller\/controller\.mjs recipient-rpc /,
		);
		const request = JSON.parse(
			[...f.files.entries()]
				.filter(([path]) => path.endsWith(".recipient.json"))
				.at(-1)![1],
		) as ExecutionGuestRpcRequest;
		requests.push(request);
		const common = {
			version: 1 as const,
			authorityClass: "root-transport-response" as const,
			operation: request.operation,
			target: request.target,
			challenge: request.challenge,
			issuedAt: request.issuedAt,
			expiresAt: request.expiresAt,
		};
		let reply: unknown;
		if (request.operation === "observe") {
			observation = fakeObservation(request);
			reply = {
				...common,
				operation: "observe",
				result: { state: "observed", observation },
			};
		} else {
			reply = {
				...common,
				result:
					mode === "pending"
						? { state: "pending", provisionId }
						: {
								state: "committed",
								receipt: { state: "committed", ...expected },
							},
			};
		}
		const value = patch ? patch(reply as ExecutionGuestRpcResponse) : reply;
		return {
			exitCode: 0,
			stderr: "",
			stdout: executionSignedBytes(value).toString("utf8"),
		};
	});
	const runtime = new PrivateBoatRecipientRuntime(f.runtime, bundle, bootstrap);
	const payload = async () => {
		const obs = await runtime.observe(
			f.allocation,
			f.attempt(),
			recipientChallenge,
		);
		const signers = await f.options.loadSigners(),
			key = signers.evidence;
		const now = Date.now(),
			expiresAt = Math.min(now + 5000, f.allocation.originalExecutionExpiresAt);
		const context = {
			protocol: "ploy-root-transport:v1" as const,
			purpose: "root-control-read" as const,
			target: obs.target,
			rootProcess: obs.rootProcess,
			registration: {
				controllerRegistrationId: ready.subject.controllerRegistrationId,
				registrationRevision: ready.registrationRevision,
				backendDeploymentId: bootstrap.trust.backendDeploymentId,
			},
			recipientPublicKeySha256: obs.recipient.publicKeySha256,
			provisionId,
			operatorOrigin: bootstrap.operatorOrigin,
		};
		const evidence = signPlatformRootRecipientEvidence(
			{
				version: 1,
				authorityClass: "platform-root-recipient-evidence",
				purpose: "execution-root-transport",
				audience: `ploy:root-transport:${bootstrap.trust.backendDeploymentId}:v1`,
				platformIssuerId: key.issuerId,
				keyId: key.keyId,
				keyRevision: key.keyRevision,
				registryRevision: key.registryRevision,
				backendDeploymentId: bootstrap.trust.backendDeploymentId,
				observation: obs,
				observationHash: rootRecipientObservationHash(obs),
				controllerRegistrationId: context.registration.controllerRegistrationId,
				registrationRevision: ready.registrationRevision,
				providerObservationReceiptId: ready.providerObservationReceiptId,
				issuedAt: now,
				expiresAt,
			},
			key.privateKey,
		);
		const ticket = Buffer.alloc(32, 0x61);
		const envelope = sealRootTransportTicket(
			ticket,
			context,
			evidence,
			ready,
			bootstrap.trust,
			now,
		);
		const grant = signPlatformRootTransportProvisionGrant(
			{
				version: 1,
				authorityClass: "platform-root-transport-provision",
				purpose: "execution-root-transport",
				audience: evidence.audience,
				platformIssuerId: key.issuerId,
				keyId: key.keyId,
				keyRevision: key.keyRevision,
				registryRevision: key.registryRevision,
				backendDeploymentId: evidence.backendDeploymentId,
				context,
				recipientEvidenceHash: rootRecipientEvidenceHash(evidence),
				envelopeHash: rootTransportProvisionEnvelopeHash(envelope),
				issuedAt: now,
				expiresAt,
			},
			key.privateKey,
		);
		expected = {
			provisionId,
			envelopeHash: grant.envelopeHash,
			ticketHash: digest(ticket),
		};
		return { envelope, evidence, grant, ready };
	};
	return {
		...f,
		port: f.runtime,
		bundle,
		bootstrap,
		ready,
		runtime,
		recipientChallenge,
		requests,
		payload,
		expected: () => ({ ...expected }),
		observation: () => observation,
		pending: () => {
			mode = "pending";
		},
		patch: (value: typeof patch) => {
			patch = value;
		},
	};
}
function createPublicSpkiDer(value: string) {
	return Buffer.from(value, "base64url");
}
function recipientTests() {
	it("observes only the exact committed recognized Root and stages PUBLIC metadata, not arbitrary commands", async () => {
		const f = await recipientFixture();
		const observed = await f.runtime.observe(
			f.allocation,
			f.attempt(),
			f.recipientChallenge,
		);
		expect(observed.rootProcess).toEqual({ pid: 123, startTicks: "1234" });
		expect(f.runtime).toBeDefined();
		expect(f.requests).toHaveLength(1);
		expect(f.requests[0].challenge).not.toBe(f.recipientChallenge);
	});
	it("compares provision/completed receipts against OWN original pins and never stages the raw ticket/signers", async () => {
		const f = await recipientFixture(),
			payload = await f.payload(),
			expected = f.expected();
		expect(
			await f.runtime.provision(f.allocation, f.attempt(), payload, expected),
		).toEqual({ state: "committed", ...expected });
		expect(
			await f.runtime.readCompleted(f.allocation, f.attempt(), expected),
		).toEqual({
			state: "committed",
			receipt: { state: "committed", ...expected },
		});
		for (const bytes of f.files.values()) {
			expect(bytes).not.toContain(Buffer.alloc(32, 0x61).toString("base64url"));
			for (const secret of f.secrets) {
				expect(bytes).not.toContain(secret);
			}
		}
	});
	it("pending is metadata only and never automatically provisions or retries", async () => {
		const f = await recipientFixture();
		f.pending();
		const result = await f.runtime.readCompleted(
			f.allocation,
			f.attempt(),
			f.expected(),
		);
		expect(result).toEqual({
			state: "pending",
			provisionId: f.expected().provisionId,
		});
		expect(f.requests.map((r) => r.operation)).toEqual(["read-completed"]);
	});
	it.each(["challenge", "target", "expiresAt", "ticketHash"])(
		"rejects scope/receipt %s substitution",
		async (mode) => {
			const f = await recipientFixture();
			f.patch((reply) => {
				const changed = structuredClone(reply);
				if (mode === "challenge") {
					changed.challenge = randomBytes(32).toString("base64url");
				}
				if (mode === "target") {
					changed.target.rootBootId = "other-root";
				}
				if (mode === "expiresAt") {
					changed.expiresAt++;
				}
				if (
					mode === "ticketHash" &&
					changed.operation !== "observe" &&
					changed.result.state === "committed"
				) {
					changed.result.receipt.ticketHash = "e".repeat(64);
				}
				return changed;
			});
			await expect(
				f.runtime.readCompleted(f.allocation, f.attempt(), f.expected()),
			).rejects.toThrow("EXECUTION_RECIPIENT_IO_UNKNOWN");
		},
	);
	it.each(["origin", "binding", "handle", "status", "signature"])(
		"denies drift in committed %s before provider IO",
		async (mode) => {
			const f = await recipientFixture();
			const runtime =
				mode === "origin"
					? new PrivateBoatRecipientRuntime(f.port, f.bundle, {
							...f.bootstrap,
							operatorOrigin: "https://other.invalid",
						})
					: f.runtime;
			if (mode === "binding") {
				f.attempt().binding.platformControllerSha256 = "e".repeat(64);
			}
			if (mode === "handle") {
				f.attempt().providerHandle = "other-handle";
			}
			if (mode === "status") {
				f.attempt().status = "unknown";
			}
			if (mode === "signature") {
				f.attempt().journal.controllerReadyEvidence!.signature =
					Buffer.alloc(64).toString("base64url");
				f.attempt().journal.slots["controller-install"]!.evidenceHash =
					executionCanonicalHash(
						"controller-ready-evidence",
						f.attempt().journal.controllerReadyEvidence,
					);
			}
			await expect(
				runtime.observe(f.allocation, f.attempt(), f.recipientChallenge),
			).rejects.toThrow();
			expect(f.requests).toHaveLength(0);
		},
	);
	it("a hung inspect is interrupted by ORIGINAL MONO residue, not a new wall-only 3s", async () => {
		const f = await recipientFixture();
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		let mono = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => mono);
		try {
			Object.defineProperty(f.port, "name", {
				get: () => {
					mono = 3950;
					return "boat";
				},
			});
			f.port.inspectState.mockImplementation(() => new Promise(() => {}));
			let outcome = "pending";
			const op = f.runtime
				.observe(f.allocation, f.attempt(), f.recipientChallenge)
				.then(
					() => {
						outcome = "resolved";
					},
					() => {
						outcome = "rejected";
					},
				);
			await vi.advanceTimersByTimeAsync(0);
			mono = 4000;
			await vi.advanceTimersByTimeAsync(50);
			expect(outcome).toBe("rejected");
			await op;
			expect(f.requests).toHaveLength(0);
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
		}
	});
	it("a same-challenge observation read retains the FIRST Root timestamp and cannot renew its 30s window", async () => {
		const f = await recipientFixture();
		const first = await f.runtime.observe(
			f.allocation,
			f.attempt(),
			f.recipientChallenge,
		);
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(first.observedAt + 1000);
			f.patch((reply) =>
				reply.operation === "observe"
					? { ...reply, result: { state: "observed", observation: first } }
					: reply,
			);
			expect(
				(
					await f.runtime.observe(
						f.allocation,
						f.attempt(),
						f.recipientChallenge,
					)
				).observedAt,
			).toBe(first.observedAt);
			vi.setSystemTime(first.observedAt + 30000);
			await expect(
				f.runtime.observe(f.allocation, f.attempt(), f.recipientChallenge),
			).rejects.toThrow("EXECUTION_RECIPIENT_IO_UNKNOWN");
		} finally {
			vi.useRealTimers();
		}
	});
}
describe(
	"fixed recipient IO shape, synthetic Source/Root responses NOT an issuing factory",
	recipientTests,
);
