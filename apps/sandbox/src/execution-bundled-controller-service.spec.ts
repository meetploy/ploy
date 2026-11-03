import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { describe, expect, it, vi } from "vitest";

import { executionRegistrationPublicTrust } from "@meetploy/sandbox-core";

import {
	PrivateBoatBundledControllerRuntime,
	executionBundledControllerInstallRequestHash,
} from "./execution-bundled-controller-runtime.js";
import { PrivateExecutionControllerService } from "./execution-controller-service.js";
import { executionLedgerStore as persistedStore } from "./execution-ledger-store.js";
import {
	fixture,
	ownedPgFixture,
} from "./testing/execution-controller.fixture.js";

const artifact = vi.hoisted(() => ({
	bundle: undefined as object | undefined,
	material: undefined as
		| { source: string; sha256: string; bytes: number }
		| undefined,
}));
vi.mock("./execution-controller-bundle.js", () => ({
	executionControllerBundleMaterial: (bundle: object) => {
		if (bundle !== artifact.bundle || !artifact.material) {
			throw new Error("EXECUTION_CONTROLLER_BUNDLE_UNAVAILABLE");
		}
		return artifact.material;
	},
}));
function bundledFixture(f: ReturnType<typeof fixture> = fixture()) {
	const source = syntheticProgram;
	const bundle = Object.freeze({
		sha256: createHash("sha256").update(source).digest("hex"),
		bytes: Buffer.byteLength(source),
	});
	artifact.bundle = bundle;
	artifact.material = Object.freeze({ ...bundle, source });
	f.attempt().binding.platformControllerSha256 = bundle.sha256;
	f.runtime.exec.mockImplementation(async () => {
		const entry = [...f.files.entries()].find(([path]) =>
			path.endsWith(".controller.json"),
		)!;
		const input = JSON.parse(entry[1]);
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
	const options = {
		...f.options,
		bundledController: {
			bundle,
			operatorConfiguration: { operatorOrigin: "https://ploy.invalid" },
		},
	};
	return { ...f, bundle, options };
}
function bundledServiceTests() {
	it("uses NEW explicit server bundle/config, journals the protected public bootstrap and never sends signing keys", async () => {
		const f = bundledFixture(),
			service = new PrivateExecutionControllerService(f.options);
		const ready = await service.install(f.scope, "attempt");
		expect(ready.platformControllerSha256).toBe(f.bundle.sha256);
		const input = JSON.parse(
			[...f.files.entries()].find(([path]) =>
				path.endsWith(".controller.json"),
			)![1],
		);
		expect(input.publicBootstrap).toEqual({
			trust: executionRegistrationPublicTrust(f.issuer),
			operatorOrigin: "https://ploy.invalid",
		});
		expect(input.authorityClass).toBe("root-controller-bootstrap");
		for (const bytes of f.files.values()) {
			for (const secret of f.secrets) {
				expect(bytes).not.toContain(secret);
			}
		}
		expect(await service.install(f.scope, "attempt")).toEqual(ready);
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	});
	it("missing config denies at server construction before any provider IO", () => {
		const f = bundledFixture();
		const options = {
			...f.options,
			bundledController: { bundle: f.bundle, operatorConfiguration: undefined },
		};
		expect(() => new PrivateExecutionControllerService(options)).toThrow(
			"EXECUTION_OPERATOR_UNAVAILABLE",
		);
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.runtime.writeFile).not.toHaveBeenCalled();
	});
	it("never substitutes the legacy default helper for a new binding without explicit recognition", async () => {
		const f = bundledFixture();
		await expect(f.service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.runtime.inspectState).not.toHaveBeenCalled();
		expect(f.runtime.exec).not.toHaveBeenCalled();
	});
	it("captures server config immutably before asynchronous Source admission", async () => {
		const f = bundledFixture(),
			service = new PrivateExecutionControllerService(f.options);
		f.options.bundledController.operatorConfiguration.operatorOrigin =
			"https://changed.invalid";
		await service.install(f.scope, "attempt");
		const input = JSON.parse(
			[...f.files.entries()].find(([path]) =>
				path.endsWith(".controller.json"),
			)![1],
		);
		expect(input.publicBootstrap.operatorOrigin).toBe("https://ploy.invalid");
	});
	it("cannot reuse a completed install receipt after a server operator configuration change", async () => {
		const f = bundledFixture();
		await new PrivateExecutionControllerService(f.options).install(
			f.scope,
			"attempt",
		);
		const options = {
			...f.options,
			bundledController: {
				bundle: f.bundle,
				operatorConfiguration: { operatorOrigin: "https://other.invalid" },
			},
		};
		await expect(
			new PrivateExecutionControllerService(options).install(
				f.scope,
				"attempt",
			),
		).rejects.toThrow();
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	});
	it("actual lock loss during staging prevents the NEW private installer command and retains its intent", async () => {
		const f = bundledFixture(),
			service = new PrivateExecutionControllerService(f.options);
		f.onWrite(f.loseLock);
		await expect(service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.runtime.writeFile).toHaveBeenCalledTimes(1);
		expect(f.runtime.exec).not.toHaveBeenCalled();
		expect(f.attempt().journal.slots["controller-install"]?.state).toBe(
			"intent",
		);
	});
	it("current issuer drift after staging cannot dispatch or sign a NEW controller", async () => {
		const f = bundledFixture(),
			service = new PrivateExecutionControllerService(f.options);
		f.onWrite(() => {
			f.issuer.issuerRevision++;
		});
		await expect(service.install(f.scope, "attempt")).rejects.toThrow();
		expect(f.runtime.exec).not.toHaveBeenCalled();
		expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
	});
	it("lost ready-commit ACK is not a second install or a different controller", async () => {
		const f = bundledFixture(),
			service = new PrivateExecutionControllerService(f.options);
		f.loseCommitAck();
		await expect(service.install(f.scope, "attempt")).rejects.toThrow();
		const ready = f.attempt().journal.controllerReadyEvidence;
		expect(ready).toBeDefined();
		f.reconnect();
		expect(await service.install(f.scope, "attempt")).toEqual(ready);
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
	});
	it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
		"ACTUAL owned PG persists NEW guarded bundle/bootstrap install once; Source/provider observation stays synthetic",
		() => actualBundledPersistence(false),
	);
	it.skipIf(process.env.PLOY_EXECUTION_LEDGER_PG_TEST !== "1")(
		"ACTUAL owned PG never repins a NEW completed controller to another operator origin",
		() => actualBundledPersistence(true),
	);
	it("a fresh later Source proof cannot renew the ORIGINAL NEW-install IO budget before privileged exec", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const base = Date.now();
			const f = bundledFixture(),
				service = new PrivateExecutionControllerService(f.options);
			f.onWrite(() => {
				if (f.runtime.writeFile.mock.calls.length === 2) {
					vi.setSystemTime(base + 29950);
				}
			});
			f.onSource(() => {
				if (f.runtime.writeFile.mock.calls.length === 2) {
					vi.setSystemTime(base + 30050);
				}
			});
			await expect(service.install(f.scope, "attempt")).rejects.toThrow(
				"EXECUTION_CONTROLLER_UNKNOWN",
			);
			expect(f.requests.length).toBeGreaterThanOrEqual(5);
			expect(f.runtime.exec).not.toHaveBeenCalled();
			expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});
	it("a fresh Source proof cannot renew original monotonic IO authority while wall time remains live", async () => {
		let mono = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => mono);
		try {
			const f = bundledFixture(),
				service = new PrivateExecutionControllerService(f.options);
			f.onWrite(() => {
				if (f.runtime.writeFile.mock.calls.length === 2) {
					mono = 30950;
				}
			});
			f.onSource(() => {
				if (f.runtime.writeFile.mock.calls.length === 2) {
					mono = 31050;
				}
			});
			await expect(service.install(f.scope, "attempt")).rejects.toThrow(
				"EXECUTION_CONTROLLER_UNKNOWN",
			);
			expect(f.requests.length).toBeGreaterThanOrEqual(5);
			expect(f.runtime.exec).not.toHaveBeenCalled();
			expect(f.attempt().journal.controllerReadyEvidence).toBeUndefined();
		} finally {
			vi.restoreAllMocks();
		}
	});
	it("the raw IO timeout is clipped to ORIGINAL remaining monotonic budget before a hung provider read", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		let mono = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => mono);
		try {
			const f = bundledFixture();
			const bootstrap = {
				trust: executionRegistrationPublicTrust(f.issuer),
				operatorOrigin: "https://ploy.invalid",
			};
			f.attempt().journal.slots["controller-install"] = {
				requestHash: executionBundledControllerInstallRequestHash(
					f.allocation,
					f.attempt(),
					f.bundle,
					bootstrap,
				),
				idempotencyKey: "PUBLIC-synthetic-hung-port",
				state: "intent",
			};
			Object.defineProperty(f.runtime, "name", {
				get: () => {
					mono = 30950;
					return "boat";
				},
			});
			f.runtime.inspectState.mockImplementation(() => new Promise(() => {}));
			const runtime = new PrivateBoatBundledControllerRuntime(
				f.runtime,
				f.bundle,
				bootstrap,
			);
			let outcome = "pending";
			const operation = runtime.install(f.allocation, f.attempt()).then(
				() => {
					outcome = "resolved";
				},
				() => {
					outcome = "rejected";
				},
			);
			await vi.advanceTimersByTimeAsync(0);
			mono = 31000;
			await vi.advanceTimersByTimeAsync(50);
			expect(outcome).toBe("rejected");
			await operation;
			expect(f.runtime.exec).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
		}
	});
	it("SDK exec timeout is reduced AFTER a fresh Source proof consumes the original remaining window", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const base = Date.now();
			const f = bundledFixture(),
				service = new PrivateExecutionControllerService(f.options);
			f.onWrite(() => {
				if (f.runtime.writeFile.mock.calls.length === 2) {
					vi.setSystemTime(base + 29950);
				}
			});
			f.onSource(() => {
				if (f.runtime.writeFile.mock.calls.length === 2) {
					vi.setSystemTime(base + 29990);
				}
			});
			await service.install(f.scope, "attempt");
			expect(f.runtime.exec).toHaveBeenCalledTimes(1);
			expect(f.runtime.exec.mock.calls[0][2]?.timeoutMs).toBeLessThanOrEqual(
				10,
			);
		} finally {
			vi.useRealTimers();
		}
	});
	it("the service passes its FIRST IO window through constructor/name lookup into a hung proof timeout", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		let mono = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => mono);
		try {
			const f = bundledFixture();
			const original = f.options.transport.getMockImplementation()!;
			f.options.transport.mockImplementation((...args) =>
				f.options.transport.mock.calls.length >= 2
					? new Promise(() => {})
					: original(...args),
			);
			Object.defineProperty(f.runtime, "name", {
				get: () => {
					mono = 30950;
					return "boat";
				},
			});
			const service = new PrivateExecutionControllerService(f.options);
			let outcome = "pending";
			const operation = service.install(f.scope, "attempt").then(
				() => {
					outcome = "resolved";
				},
				() => {
					outcome = "rejected";
				},
			);
			await vi.advanceTimersByTimeAsync(0);
			mono = 31000;
			await vi.advanceTimersByTimeAsync(50);
			expect(outcome).toBe("rejected");
			await operation;
			expect(f.runtime.exec).not.toHaveBeenCalled();
			expect(f.runtime.writeFile).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			vi.restoreAllMocks();
		}
	});
}
describe(
	"NEW guarded recognized-bundle service, synthetic Source/port NOT provider proof",
	bundledServiceTests,
);
const syntheticProgram =
	"PUBLIC SYNTHETIC non-installable program; only unit port shape, NOT Root proof";
async function actualBundledPersistence(changeOrigin: boolean) {
	const hash = createHash("sha256").update(syntheticProgram).digest("hex");
	const pg = await ownedPgFixture(false, false, hash);
	try {
		const f = bundledFixture(pg);
		const options = { ...f.options, store: persistedStore };
		const service = new PrivateExecutionControllerService(options);
		const ready = await service.install(f.scope, f.attempt().id);
		const row = await persistedStore.attempt(f.scope, f.attempt().id);
		expect(row?.status).toBe("controller-ready");
		expect(row?.binding.platformControllerSha256).toBe(f.bundle.sha256);
		expect(row?.journal.controllerReadyEvidence).toEqual(ready);
		const body = JSON.parse(
			[...f.files.entries()].find(([path]) =>
				path.endsWith(".controller.json"),
			)![1],
		);
		expect(body.publicBootstrap.trust).toEqual(
			executionRegistrationPublicTrust(f.issuer),
		);
		expect(row?.journal.slots["controller-install"]?.requestHash).toBeDefined();
		if (changeOrigin) {
			const changedOptions = {
				...options,
				bundledController: {
					bundle: f.bundle,
					operatorConfiguration: { operatorOrigin: "https://changed.invalid" },
				},
			};
			await expect(
				new PrivateExecutionControllerService(changedOptions).install(
					f.scope,
					f.attempt().id,
				),
			).rejects.toThrow();
		} else {
			expect(await service.install(f.scope, f.attempt().id)).toEqual(ready);
		}
		expect(f.runtime.exec).toHaveBeenCalledTimes(1);
		expect(
			(await persistedStore.attempt(f.scope, f.attempt().id))?.journal,
		).toEqual(row?.journal);
	} finally {
		await pg.cleanup();
	}
}
