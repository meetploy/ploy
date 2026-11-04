import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
	executionRegistrationPublicTrust,
	executionSignedBytes,
	signExecutionProofResponse,
} from "@meetploy/sandbox-core";
import { rootTransportProvisionEnvelopeHash } from "@meetploy/sandbox-core/root-provision";
import { openRootTransportTicket } from "@meetploy/sandbox-core/root-transport";

import { PrivateExecutionControllerService } from "./execution-controller-service.js";
import { createPrivateExecutionRootTicketService } from "./execution-root-ticket-service.js";
import { fixture } from "./testing/execution-controller.fixture.js";

import type { ExecutionGuestRpcRequest } from "./execution-guest-rpc.js";
import type { ExecutionLedgerStore } from "@meetploy/sandbox-core";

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
		return { ...state.bundle, source: "SYNTHETIC Root program fixture ONLY" };
	},
}));
vi.mock("./execution-ledger-store.js", () => ({
	executionLedgerStore: new Proxy(
		{},
		{
			get: (_target, property) =>
				state.current!.options.store[property as keyof ExecutionLedgerStore],
		},
	),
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
function digest(value: Uint8Array) {
	return createHash("sha256").update(value).digest("hex");
}
async function flowFixture() {
	const bundle = Object.freeze({
		sha256: digest(Buffer.from("SYNTHETIC Root program fixture ONLY")),
		bytes: 36,
	});
	state.bundle = bundle;
	const f = fixture(bundle.sha256);
	state.current = f;
	vi.spyOn(globalThis, "fetch").mockImplementation(f.options.transport);
	const originalUpdate = f.options.store.updateAttempt;
	f.options.store.updateAttempt = vi.fn(
		async (...args: Parameters<ExecutionLedgerStore["updateAttempt"]>) => {
			await originalUpdate(...args);
			if (
				args[2].journal.rootTransport?.state !== "committed" &&
				args[2].journal.rootTransport
			) {
				f.allocation.status = "held";
			}
		},
	);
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
		bundledController: { bundle, operatorConfiguration: operator },
	}).install(f.scope, "attempt");
	const pair = generateKeyPairSync("x25519"),
		der = pair.publicKey.export({ type: "spki", format: "der" });
	let lostAck = false,
		failObserve = false,
		pending = false;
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
			if (failObserve) {
				throw Error("synthetic observe lost ACK");
			}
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
						publicKeySha256: digest(der),
						provisionId: "synthetic-original-provision",
					},
					observedAt: Date.now(),
				},
			};
		} else if (request.operation === "provision") {
			const { envelope, evidence, ready } = request.payload;
			const plaintext = openRootTransportTicket(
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
					ticketHash: digest(plaintext),
				};
			} finally {
				plaintext.fill(0);
			}
			if (lostAck) {
				throw Error(
					"synthetic lost ACK AFTER decrypt; NOT actual Root fsync proof",
				);
			}
			result = { state: "committed", receipt };
		} else {
			result = pending
				? { state: "pending", provisionId: "synthetic-original-provision" }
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
		failObserve: () => {
			failObserve = true;
		},
		pending: () => {
			pending = true;
		},
	};
}
describe("actual server-only composition with SYNTHETIC store/SDK/Source fixtures, NOT Root or provider completion authority", () => {
	it("owns random ticket and exact Root pins through forward metadata without returning raw secret or accepting caller payload", async () => {
		const f = await flowFixture();
		const result = await f.service.provision(f.scope, "attempt");
		expect(result.state).toBe("committed");
		expect(f.requests.map((r) => r.operation)).toEqual([
			"observe",
			"provision",
		]);
		expect(f.attempt().journal.rootTransport).toEqual(result);
		expect(f.allocation.status).toBe("open");
		expect(JSON.stringify(result)).not.toMatch(/PRIVATE KEY|Root-Transport /);
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		expect(f.requests).toHaveLength(2);
	});
	it("persists observing before Source revocation blocks EVERY first SDK use", async () => {
		const f = await flowFixture();
		f.onSource(() => f.revokeFunding());
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.attempt().journal.rootTransport?.state).toBe("unknown");
		expect(f.allocation.status).toBe("held");
	});
	it("rechecks current admission AFTER a real SDK method getter before writing", async () => {
		const f = await flowFixture();
		const write = f.runtime.writeFile;
		Object.defineProperty(f.runtime, "writeFile", {
			configurable: true,
			get() {
				f.revokeFunding();
				return write;
			},
		});
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		expect(write).not.toHaveBeenCalled();
		expect(f.requests).toHaveLength(0);
		expect(f.allocation.status).toBe("held");
	});
	it("unknown prepared never resends; explicit same-RAM positive historical read compares OWN exact three pins", async () => {
		const f = await flowFixture();
		f.loseAck();
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.rootTransport?.state).toBe("unknown");
		expect(f.allocation.status).toBe("held");
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		const result = await f.service.readCompleted(f.scope, "attempt");
		expect(result.state).toBe("committed");
		expect(f.requests.map((r) => r.operation)).toEqual([
			"observe",
			"provision",
			"read-completed",
		]);
		expect(f.allocation.status).toBe("open");
	});
	it("a new factory cannot reconstruct ownership from DB metadata, owner labels or receipt hashes", async () => {
		const f = await flowFixture();
		f.loseAck();
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		const restarted = createPrivateExecutionRootTicketService(
			f.bundle,
			f.operator,
		);
		await expect(restarted.readCompleted(f.scope, "attempt")).rejects.toThrow();
		await expect(restarted.provision(f.scope, "attempt")).rejects.toThrow();
		expect(f.requests.map((r) => r.operation)).toEqual([
			"observe",
			"provision",
		]);
		expect(f.allocation.status).toBe("held");
	});
	it("unknown observing cannot acquire prepared metadata or be lazily completed", async () => {
		const f = await flowFixture();
		f.failObserve();
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.rootTransport?.state).toBe("unknown");
		expect(f.attempt().journal.rootTransport).not.toHaveProperty("prepared");
		await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
		expect(f.requests.map((r) => r.operation)).toEqual(["observe"]);
	});
	it("a pending read retains the original prepared unknown hold without resending provision", async () => {
		const f = await flowFixture();
		f.loseAck();
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		f.pending();
		await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
		expect(f.attempt().journal.rootTransport?.state).toBe("unknown");
		expect(f.allocation.status).toBe("held");
		expect(f.requests.map((r) => r.operation)).toEqual([
			"observe",
			"provision",
			"read-completed",
		]);
	});
});
it("never uses an SDK after the ORIGINAL signed grant expires during a method getter, even when a fresh Source proof would be valid", async () => {
	const f = await flowFixture();
	let proofs = 0;
	vi.mocked(globalThis.fetch).mockImplementation(async (...args) => {
		const response = await f.options.transport(...args);
		proofs++;
		if (proofs !== 5) {
			return response;
		}
		const { signature: _signature, ...body } = await response.json();
		return Response.json(
			signExecutionProofResponse(
				{ ...body, expiresAt: Date.now() + 200 },
				f.secrets[2],
			),
		);
	});
	const inspect = f.runtime.inspectState,
		wall = Date.now.bind(Date);
	let lookups = 0,
		offset = 0;
	vi.spyOn(Date, "now").mockImplementation(() => wall() + offset);
	Object.defineProperty(f.runtime, "inspectState", {
		configurable: true,
		get() {
			lookups++;
			if (lookups === 2) {
				offset = 1000;
			}
			return inspect;
		},
	});
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	expect(inspect).toHaveBeenCalledTimes(1);
	expect(f.requests.map((request) => request.operation)).toEqual(["observe"]);
	expect(f.allocation.status).toBe("held");
});
afterEach(() => {
	vi.useRealTimers();
});
it("returns UNKNOWN within the bounded cleanup window even if the original custody SQL await never acknowledges or releases its lock", async () => {
	const f = await flowFixture();
	let reached!: () => void;
	const atWrite = new Promise<void>((resolve) => {
		reached = resolve;
	});
	f.options.store.updateAttempt = vi.fn(async () => {
		reached();
		await new Promise<void>(() => undefined);
	});
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let settled = false;
	void f.service.provision(f.scope, "attempt").then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	await atWrite;
	await vi.advanceTimersByTimeAsync(34000);
	expect(settled).toBe(true);
	expect(f.runtime.inspectState).not.toHaveBeenCalled();
});
it("permits ONLY historical same-RAM completion after delivery expires, never another provision", async () => {
	const f = await flowFixture();
	f.loseAck();
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	const wall = Date.now.bind(Date);
	vi.spyOn(Date, "now").mockImplementation(() => wall() + 31000);
	const result = await f.service.readCompleted(f.scope, "attempt");
	expect(result.state).toBe("committed");
	expect(f.requests.map((r) => r.operation)).toEqual([
		"observe",
		"provision",
		"read-completed",
	]);
});
it("expired original allocation never allows even historical read or SDK use", async () => {
	const f = await flowFixture();
	f.loseAck();
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	const wall = Date.now.bind(Date);
	vi.spyOn(Date, "now").mockImplementation(() => wall() + 310000);
	await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
	expect(f.requests.map((r) => r.operation)).toEqual(["observe", "provision"]);
});
it("clock rollback permanently invalidates the original RAM owner; clock recovery cannot revive it", async () => {
	const f = await flowFixture();
	f.loseAck();
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	const wall = Date.now.bind(Date),
		spy = vi.spyOn(Date, "now").mockImplementation(() => wall() - 1000);
	await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
	spy.mockRestore();
	await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
	expect(f.requests.map((r) => r.operation)).toEqual(["observe", "provision"]);
});
it("current Source revocation also blocks late historical reconciliation before all SDKs", async () => {
	const f = await flowFixture();
	f.loseAck();
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	f.revokeFunding();
	await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
	expect(f.requests.map((r) => r.operation)).toEqual(["observe", "provision"]);
	expect(f.allocation.status).toBe("held");
});
it("a short freshly signed Source proof cannot survive monotonic expiry while wall time is frozen during the following actual-row await", async () => {
	const f = await flowFixture();
	let proofs = 0,
		advanced = false;
	const wall = Date.now(),
		mono = performance.now.bind(performance);
	let offset = 0;
	vi.spyOn(Date, "now").mockReturnValue(wall);
	vi.spyOn(performance, "now").mockImplementation(() => mono() + offset);
	vi.mocked(globalThis.fetch).mockImplementation(async (...args) => {
		const response = await f.options.transport(...args);
		proofs++;
		if (proofs !== 2) {
			return response;
		}
		const { signature: _signature, ...body } = await response.json();
		return Response.json(
			signExecutionProofResponse(
				{ ...body, expiresAt: wall + 50 },
				f.secrets[2],
			),
		);
	});
	const read = f.options.store.allocation;
	f.options.store.allocation = vi.fn(async (...args) => {
		const result = await read(args[0]);
		if (proofs === 2 && !advanced) {
			advanced = true;
			offset += 100;
		}
		return result;
	});
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	expect(advanced).toBe(true);
	expect(f.runtime.inspectState).not.toHaveBeenCalled();
	expect(f.requests).toHaveLength(0);
	expect(f.allocation.status).toBe("held");
});
it("late historical read also retains a short Source proof's ORIGINAL monotonic expiry with frozen wall", async () => {
	const f = await flowFixture();
	f.loseAck();
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	f.runtime.inspectState.mockClear();
	let proofs = 0,
		advanced = false;
	const wall = Date.now(),
		mono = performance.now.bind(performance);
	let offset = 0;
	vi.spyOn(Date, "now").mockReturnValue(wall);
	vi.spyOn(performance, "now").mockImplementation(() => mono() + offset);
	vi.mocked(globalThis.fetch).mockImplementation(async (...args) => {
		const response = await f.options.transport(...args);
		proofs++;
		if (proofs !== 1) {
			return response;
		}
		const { signature: _signature, ...body } = await response.json();
		return Response.json(
			signExecutionProofResponse(
				{ ...body, expiresAt: wall + 50 },
				f.secrets[2],
			),
		);
	});
	const read = f.options.store.allocation;
	f.options.store.allocation = vi.fn(async (...args) => {
		const result = await read(args[0]);
		if (proofs === 1 && !advanced) {
			advanced = true;
			offset += 100;
		}
		return result;
	});
	await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
	expect(advanced).toBe(true);
	expect(f.runtime.inspectState).not.toHaveBeenCalled();
	expect(f.requests.map((r) => r.operation)).toEqual(["observe", "provision"]);
	expect(f.allocation.status).toBe("held");
});
it("short Source monotonic expiry across an SDK await forbids all subsequent SDK uses", async () => {
	const f = await flowFixture();
	let proofs = 0;
	const wall = Date.now(),
		mono = performance.now.bind(performance);
	let offset = 0;
	vi.spyOn(Date, "now").mockReturnValue(wall);
	vi.spyOn(performance, "now").mockImplementation(() => mono() + offset);
	vi.mocked(globalThis.fetch).mockImplementation(async (...args) => {
		const response = await f.options.transport(...args);
		proofs++;
		if (proofs !== 2) {
			return response;
		}
		const { signature: _signature, ...body } = await response.json();
		return Response.json(
			signExecutionProofResponse(
				{ ...body, expiresAt: wall + 50 },
				f.secrets[2],
			),
		);
	});
	f.runtime.inspectState.mockImplementationOnce(async () => {
		offset += 100;
		return "running";
	});
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	expect(f.runtime.inspectState).toHaveBeenCalledTimes(1);
	expect(f.runtime.writeFile).not.toHaveBeenCalled();
	expect(f.requests).toHaveLength(0);
	expect(f.allocation.status).toBe("held");
});
it("two concurrent historical reads cannot demote a positively acknowledged owner and reopen it for another read", async () => {
	const f = await flowFixture();
	f.loseAck();
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	const values = await Promise.allSettled([
		f.service.readCompleted(f.scope, "attempt"),
		f.service.readCompleted(f.scope, "attempt"),
	]);
	expect(values.filter((v) => v.status === "fulfilled")).toHaveLength(1);
	await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
	expect(f.requests.map((r) => r.operation)).toEqual([
		"observe",
		"provision",
		"read-completed",
	]);
});
it("unknown cleanup never adopts an externally changed attempt CAS merely because its custody journal matches history", async () => {
	const f = await flowFixture();
	f.loseAck();
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	const changed = structuredClone(f.attempt());
	changed.casRevision++;
	f.setAttempt(changed);
	await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
	await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
	expect(f.requests.map((r) => r.operation)).toEqual(["observe", "provision"]);
});
it.each(["row", "unlock"])(
	"the original historical READ Source proof survives the FINAL %s boundary only within its OWN monotonic expiry",
	async (boundary) => {
		const f = await flowFixture();
		f.loseAck();
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		const wall = Date.now(),
			mono = performance.now();
		let offset = 0,
			proofs = 0,
			advanced = false;
		vi.spyOn(Date, "now").mockReturnValue(wall);
		vi.spyOn(performance, "now").mockImplementation(() => mono + offset);
		vi.mocked(globalThis.fetch).mockImplementation(async (...args) => {
			const response = await f.options.transport(...args);
			proofs++;
			if (proofs !== 1) {
				return response;
			}
			const { signature: _signature, ...body } = await response.json();
			return Response.json(
				signExecutionProofResponse(
					{ ...body, expiresAt: wall + 50 },
					f.secrets[2],
				),
			);
		});
		const advance = () => {
			if (
				f.attempt().journal.rootTransport?.state === "committed" &&
				!advanced
			) {
				advanced = true;
				offset = 100;
			}
		};
		if (boundary === "row") {
			const read = f.options.store.allocation;
			f.options.store.allocation = vi.fn(async (scope) => {
				const value = await read(scope);
				advance();
				return value;
			});
		} else {
			const lock = f.options.store.withAllocationLock;
			f.options.store.withAllocationLock = async (scope, run) => {
				const value = await lock(scope, run);
				advance();
				return value;
			};
		}
		await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
		expect(advanced).toBe(true);
		expect(f.requests.map((r) => r.operation)).toEqual([
			"observe",
			"provision",
			"read-completed",
		]);
	},
);
it.each(["row", "unlock"])(
	"direct provision cannot ACK after its OWN signed grant expires at the FINAL %s boundary",
	async (boundary) => {
		const f = await flowFixture();
		const wall = Date.now(),
			mono = performance.now();
		let offset = 0,
			proofs = 0,
			advanced = false;
		vi.spyOn(Date, "now").mockReturnValue(wall);
		vi.spyOn(performance, "now").mockImplementation(() => mono + offset);
		vi.mocked(globalThis.fetch).mockImplementation(async (...args) => {
			const response = await f.options.transport(...args);
			proofs++;
			if (proofs !== 5) {
				return response;
			}
			const { signature: _signature, ...body } = await response.json();
			return Response.json(
				signExecutionProofResponse(
					{ ...body, expiresAt: wall + 50 },
					f.secrets[2],
				),
			);
		});
		const advance = () => {
			if (
				f.attempt().journal.rootTransport?.state === "committed" &&
				!advanced
			) {
				advanced = true;
				offset = 100;
			}
		};
		if (boundary === "row") {
			const read = f.options.store.allocation;
			f.options.store.allocation = vi.fn(async (scope) => {
				const value = await read(scope);
				advance();
				return value;
			});
		} else {
			const lock = f.options.store.withAllocationLock;
			f.options.store.withAllocationLock = async (scope, run) => {
				const value = await lock(scope, run);
				advance();
				return value;
			};
		}
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		expect(advanced).toBe(true);
		expect(f.requests.map((r) => r.operation)).toEqual([
			"observe",
			"provision",
		]);
	},
);
it("rollback first observed AFTER final unlock permanently invalidates the RAM owner before any pure proof check can short-circuit it", async () => {
	const f = await flowFixture();
	f.loseAck();
	await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
	const wall = Date.now.bind(Date);
	let offset = 0;
	const clock = vi.spyOn(Date, "now").mockImplementation(() => wall() + offset);
	const lock = f.options.store.withAllocationLock;
	f.options.store.withAllocationLock = async (scope, run) => {
		const value = await lock(scope, run);
		if (f.attempt().journal.rootTransport?.state === "committed") {
			offset = -1000;
		}
		return value;
	};
	await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
	clock.mockRestore();
	f.options.store.withAllocationLock = lock;
	await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
	expect(f.requests.map((r) => r.operation)).toEqual([
		"observe",
		"provision",
		"read-completed",
	]);
});
it.each(["wall", "mono"])(
	"the ORIGINAL overall READ3s %s entry cannot expire during unlock and still acknowledge under a longer Source proof",
	async (kind) => {
		const f = await flowFixture();
		f.loseAck();
		await expect(f.service.provision(f.scope, "attempt")).rejects.toThrow();
		const wall = Date.now(),
			mono = performance.now();
		let offset = 0;
		vi.spyOn(Date, "now").mockImplementation(
			() => wall + (kind === "wall" ? offset : 0),
		);
		vi.spyOn(performance, "now").mockImplementation(
			() => mono + (kind === "mono" ? offset : 0),
		);
		const lock = f.options.store.withAllocationLock;
		f.options.store.withAllocationLock = async (scope, run) => {
			const value = await lock(scope, run);
			if (f.attempt().journal.rootTransport?.state === "committed") {
				offset = 3500;
			}
			return value;
		};
		await expect(f.service.readCompleted(f.scope, "attempt")).rejects.toThrow();
		expect(offset).toBe(3500);
		expect(f.requests.map((r) => r.operation)).toEqual([
			"observe",
			"provision",
			"read-completed",
		]);
	},
);
