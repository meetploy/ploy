import { createHash } from "node:crypto";
import { createServer } from "node:http";

import { ResponseError } from "@boatdev/sdk";
import { describe, expect, test, vi } from "vitest";

import { SandboxCreationRefusedError } from "@meetploy/sandbox-core";

import { BoatRuntime, createBoatApi } from "./boat-runtime.js";

import type { BoatApi, CreateRequest } from "@boatdev/sdk";
import type { RuntimeLaunchSpec } from "@meetploy/sandbox-core";
import type { SandboxCapabilityProfile } from "@meetploy/shared";

type CreationSpec = RuntimeLaunchSpec & {
	reserveCreation?: (
		requestHash: string,
		binding?: {
			snapshotId: string | null;
			profile: SandboxCapabilityProfile | null;
		},
	) => Promise<string>;
	onAllocated?: (handle: string) => Promise<void>;
	creationPending?: boolean;
};
function launchSpec(extra: Partial<CreationSpec> = {}): CreationSpec {
	return {
		id: "record-fixture",
		projectId: "project-fixture",
		image: "",
		volumeName: "",
		env: { ZZZ: "private-env-fixture", AAA: "a" },
		machineType: "small",
		ttlSeconds: 600,
		...extra,
	};
}
function fixture(
	options: { loseAck?: boolean; notReady?: boolean; previous?: string } = {},
) {
	const events: string[] = [];
	const machines = new Map<string, { id: string; body: string }>();
	let dispatch = 0;
	let lost = false;
	const api = {
		create: vi.fn(async (request: CreateRequest) => {
			events.push("create");
			const key = request.idempotencyKey ?? `unprotected-${++dispatch}`;
			const body = JSON.stringify(request.createSandboxRequest);
			let machine = machines.get(key);
			if (!machine) {
				machine = { id: `bx_fixture${machines.size + 1}`, body };
				machines.set(key, machine);
			}
			if (machine.body !== body) {
				throw new Error("provider_idempotency_body_drift");
			}
			if (options.loseAck && !lost) {
				lost = true;
				throw new Error("create_ack_lost");
			}
			return { sandbox: { id: machine.id } };
		}),
		get: vi.fn(async ({ sandboxId }: { sandboxId: string }) => {
			events.push(`get:${sandboxId}`);
			return {
				sandbox: {
					state: options.previous ?? (options.notReady ? "error" : "ready"),
					snapshotAvailable: true,
				},
			};
		}),
		getNamedSnapshot: vi.fn(async () => {
			events.push("template");
			return { snapshot: { status: "ready", snapshotId: "snapshot-fixture" } };
		}),
		update: vi.fn(async () => {
			events.push("name");
			return {};
		}),
		deleteSandbox: vi.fn(async () => ({ operation: { id: "delete-fixture" } })),
		getDeletionOperation: vi.fn(async () => ({
			operation: { status: "completed" },
		})),
		resume: vi.fn(async () => ({})),
	};
	const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const runtime = new BoatRuntime({
		api: api as unknown as BoatApi,
		org: "wallet-fixture",
		logger,
	});
	let hash: string | undefined;
	let savedBinding: string | undefined;
	const reserveCreation = vi.fn(
		async (
			requestHash: string,
			binding?: {
				snapshotId: string | null;
				profile: SandboxCapabilityProfile | null;
			},
		) => {
			events.push("reserve");
			if (hash && hash !== requestHash) {
				throw new Error("creation_request_drift");
			}
			const encoded = JSON.stringify(binding);
			if (savedBinding && savedBinding !== encoded) {
				throw new Error("creation_binding_drift");
			}
			hash = requestHash;
			savedBinding = encoded;
			return "persisted-create-key-fixture";
		},
	);
	const onAllocated = vi.fn(async (handle: string) => {
		events.push(`allocated:${handle}`);
	});
	return {
		api,
		runtime,
		machines,
		events,
		logger,
		reserveCreation,
		onAllocated,
	};
}
function persistedCreateTests() {
	test("refuses actual create without a persisted reservation hook", async () => {
		const f = fixture();
		await expect(f.runtime.launch(launchSpec())).rejects.toThrow("reservation");
		expect(f.api.create).not.toHaveBeenCalled();
	});
	test("lost create acknowledgement retries the exact persisted key and creates one VM", async () => {
		const f = fixture({ loseAck: true });
		const spec = launchSpec({
			reserveCreation: f.reserveCreation,
			onAllocated: f.onAllocated,
		});
		await expect(f.runtime.launch(spec)).rejects.toThrow("create_ack_lost");
		expect(f.onAllocated).not.toHaveBeenCalled();
		const retried = { ...spec, env: { AAA: "a", ZZZ: "private-env-fixture" } };
		const restarted = new BoatRuntime({
			api: f.api as unknown as BoatApi,
			org: "wallet-fixture",
			logger: f.logger,
		});
		await expect(restarted.launch(retried)).resolves.toBe("bx_fixture1");
		expect(f.machines.size).toBe(1);
		expect(f.api.create).toHaveBeenCalledTimes(2);
		for (const [request] of f.api.create.mock.calls) {
			expect(request.idempotencyKey).toBe("persisted-create-key-fixture");
			expect(request.createSandboxRequest).not.toHaveProperty("idempotencyKey");
		}
		expect(f.reserveCreation).toHaveBeenCalledTimes(2);
		expect(f.reserveCreation.mock.calls[0][0]).toBe(
			f.reserveCreation.mock.calls[1][0],
		);
	});
	test("reserves the canonical actual payload and snapshots sorted env before awaiting storage", async () => {
		const f = fixture();
		const spec = launchSpec();
		const reserve = vi.fn(
			async (
				hash: string,
				binding?: {
					snapshotId: string | null;
					profile: SandboxCapabilityProfile | null;
				},
			) => {
				spec.env.ZZZ = "changed-after-reservation";
				return await f.reserveCreation(hash, binding);
			},
		);
		await f.runtime.launch({
			...spec,
			reserveCreation: reserve,
			onAllocated: f.onAllocated,
		});
		const expected = JSON.stringify({
			createSandboxRequest: {
				env: { AAA: "a", ZZZ: "private-env-fixture" },
				noEnv: true,
				ttlSeconds: 600,
				type: "small",
			},
			org: "wallet-fixture",
		});
		expect(reserve).toHaveBeenCalledWith(
			createHash("sha256").update(expected).digest("hex"),
			{ snapshotId: null, profile: null },
		);
		expect(f.api.create.mock.calls[0][0].createSandboxRequest?.env).toEqual({
			AAA: "a",
			ZZZ: "private-env-fixture",
		});
		expect(JSON.stringify(f.reserveCreation.mock.calls)).not.toContain(
			"private-env-fixture",
		);
		expect(JSON.stringify(f.logger.info.mock.calls)).not.toContain(
			"private-env-fixture",
		);
	});
	test("records allocation before readiness checks, post-template check and naming", async () => {
		const f = fixture();
		await f.runtime.launch(
			launchSpec({
				template: "project-template",
				templateSnapshotId: "snapshot-fixture",
				reserveCreation: f.reserveCreation,
				onAllocated: f.onAllocated,
			}),
		);
		const index = f.events.indexOf("allocated:bx_fixture1");
		expect(f.events.indexOf("reserve")).toBeLessThan(
			f.events.indexOf("create"),
		);
		expect(index).toBeGreaterThan(f.events.indexOf("create"));
		expect(index).toBeLessThan(f.events.indexOf("get:bx_fixture1"));
		expect(index).toBeLessThan(f.events.lastIndexOf("template"));
		expect(index).toBeLessThan(f.events.indexOf("name"));
	});
	test("allocation persistence failure never destroys or starts using the allocated VM", async () => {
		const f = fixture();
		const onAllocated = vi.fn(async () => {
			throw new Error("allocation_store_unavailable");
		});
		await expect(
			f.runtime.launch(
				launchSpec({ reserveCreation: f.reserveCreation, onAllocated }),
			),
		).rejects.toThrow("allocation_store_unavailable");
		expect(f.api.get).not.toHaveBeenCalled();
		expect(f.api.update).not.toHaveBeenCalled();
		expect(f.api.deleteSandbox).not.toHaveBeenCalled();
		await expect(
			f.runtime.launch(
				launchSpec({
					reserveCreation: f.reserveCreation,
					onAllocated: f.onAllocated,
				}),
			),
		).resolves.toBe("bx_fixture1");
		expect(f.machines.size).toBe(1);
	});
	test("an initializing allocation remains recoverable when readiness fails", async () => {
		const f = fixture({ notReady: true });
		await expect(
			f.runtime.launch(
				launchSpec({
					reserveCreation: f.reserveCreation,
					onAllocated: f.onAllocated,
				}),
			),
		).rejects.toThrow("entered state error");
		expect(f.onAllocated).toHaveBeenCalledWith("bx_fixture1");
		expect(f.api.deleteSandbox).not.toHaveBeenCalled();
	});
	test.each(["", "bad\nkey", " ", "k".repeat(256)])(
		"invalid persisted key %j cannot silently become a non-idempotent create",
		async (key) => {
			const f = fixture();
			await expect(
				f.runtime.launch(
					launchSpec({
						reserveCreation: async () => key,
						onAllocated: f.onAllocated,
					}),
				),
			).rejects.toThrow("reservation");
			expect(f.api.create).not.toHaveBeenCalled();
		},
	);
	test("expired or changed reservations fail before another create dispatch", async () => {
		const f = fixture({ loseAck: true });
		await expect(
			f.runtime.launch(
				launchSpec({
					reserveCreation: f.reserveCreation,
					onAllocated: f.onAllocated,
				}),
			),
		).rejects.toThrow();
		await expect(
			f.runtime.launch(
				launchSpec({
					env: { DIFFERENT: "payload" },
					reserveCreation: f.reserveCreation,
					onAllocated: f.onAllocated,
				}),
			),
		).rejects.toThrow("creation_request_drift");
		await expect(
			f.runtime.launch(
				launchSpec({
					reserveCreation: async () => {
						throw new Error("reservation_expired");
					},
					onAllocated: f.onAllocated,
				}),
			),
		).rejects.toThrow("reservation_expired");
		expect(f.api.create).toHaveBeenCalledOnce();
	});
	test("healthy reuse never reserves a new creation attempt", async () => {
		const f = fixture({ previous: "ready" });
		await expect(
			f.runtime.launch(
				launchSpec({
					previousHandle: "bx_existing",
					reserveCreation: f.reserveCreation,
					onAllocated: f.onAllocated,
				}),
			),
		).resolves.toBe("bx_existing");
		expect(f.reserveCreation).not.toHaveBeenCalled();
		expect(f.onAllocated).not.toHaveBeenCalled();
		expect(f.api.create).not.toHaveBeenCalled();
	});
	test("an errored existing disk is not creation eligibility", async () => {
		const f = fixture({ previous: "error" });
		await expect(
			f.runtime.launch(
				launchSpec({
					previousHandle: "bx_existing",
					reserveCreation: f.reserveCreation,
					onAllocated: f.onAllocated,
				}),
			),
		).rejects.toThrow("preserving its disk");
		expect(f.reserveCreation).not.toHaveBeenCalled();
		expect(f.api.create).not.toHaveBeenCalled();
	});
	test("a pending unknown creation cannot adopt an old ready handle and forget the SDK attempt", async () => {
		const f = fixture({ loseAck: true, previous: "ready" });
		const spec = launchSpec({
			reserveCreation: f.reserveCreation,
			onAllocated: f.onAllocated,
		});
		await expect(f.runtime.launch(spec)).rejects.toThrow("create_ack_lost");
		await expect(
			f.runtime.launch({
				...spec,
				previousHandle: "bx_old",
				creationPending: true,
			}),
		).resolves.toBe("bx_fixture1");
		expect(f.api.create).toHaveBeenCalledTimes(2);
		expect(f.machines.size).toBe(1);
		expect(f.api.get).not.toHaveBeenCalledWith({ sandboxId: "bx_old" });
	});
	test.each([
		{ env: { CHANGED: "value" } },
		{ machineType: "large" },
		{ ttlSeconds: 599 },
		{ template: "project-template", templateSnapshotId: "snapshot-fixture" },
	])("actual wire drift %j never dispatches another create", async (change) => {
		const f = fixture({ loseAck: true });
		const spec = launchSpec({
			reserveCreation: f.reserveCreation,
			onAllocated: f.onAllocated,
		});
		await expect(f.runtime.launch(spec)).rejects.toThrow("create_ack_lost");
		await expect(f.runtime.launch({ ...spec, ...change })).rejects.toThrow(
			"creation_request_drift",
		);
		expect(f.api.create).toHaveBeenCalledOnce();
	});
	test.each(["small", "default", "large"])(
		"an unanswered create on %s is repeated with the same key, and never on another size",
		async (machineType) => {
			const f = fixture({ loseAck: true });
			const spec = launchSpec({
				machineType,
				reserveCreation: f.reserveCreation,
				onAllocated: f.onAllocated,
			});
			await expect(f.runtime.launch(spec)).rejects.toThrow("create_ack_lost");
			for (const other of ["small", "default", "large"]) {
				if (other !== machineType) {
					await expect(
						f.runtime.launch({ ...spec, machineType: other }),
					).rejects.toThrow("creation_request_drift");
				}
			}
			expect(f.api.create).toHaveBeenCalledOnce();
			await expect(f.runtime.launch(spec)).resolves.toBe("bx_fixture1");
			expect(f.machines.size).toBe(1);
			expect(
				f.api.create.mock.calls.map(([request]) => [
					request.idempotencyKey,
					request.createSandboxRequest?.type,
				]),
			).toEqual([
				["persisted-create-key-fixture", machineType],
				["persisted-create-key-fixture", machineType],
			]);
		},
	);
	test.each([
		[403, "machine_class_plan_required", true],
		[403, "trial_machine_class_not_allowed", true],
		[403, "forbidden", false],
		[400, "machine_class_plan_required", false],
		[409, "trial_machine_class_not_allowed", false],
	])(
		"HTTP %i %s at create is a certain refusal: %s",
		async (status, code, refused) => {
			const f = fixture();
			f.api.create.mockRejectedValue(
				new ResponseError(
					Response.json({ ok: false, code, message: code }, { status }),
				),
			);
			const error: unknown = await f.runtime
				.launch(
					launchSpec({
						machineType: "large",
						reserveCreation: f.reserveCreation,
						onAllocated: f.onAllocated,
					}),
				)
				.catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect(error instanceof SandboxCreationRefusedError).toBe(refused);
			expect(f.api.create).toHaveBeenCalledOnce();
		},
	);
	test("wallet drift is part of the actual wire reservation", async () => {
		const f = fixture({ loseAck: true });
		const spec = launchSpec({
			reserveCreation: f.reserveCreation,
			onAllocated: f.onAllocated,
		});
		await expect(f.runtime.launch(spec)).rejects.toThrow("create_ack_lost");
		const other = new BoatRuntime({
			api: f.api as unknown as BoatApi,
			org: "different-wallet",
		});
		await expect(other.launch(spec)).rejects.toThrow("creation_request_drift");
		expect(f.api.create).toHaveBeenCalledOnce();
	});
	test("effective global snapshot pin and profile are separate from the wire hash", async () => {
		const f = fixture({ loseAck: true });
		const spec = launchSpec({
			reserveCreation: f.reserveCreation,
			onAllocated: f.onAllocated,
			capabilityProfile: "isolated",
		});
		const first = new BoatRuntime({
			api: f.api as unknown as BoatApi,
			org: "wallet-fixture",
			template: "global-template",
			templateSnapshotId: "snapshot-fixture",
		});
		await expect(first.launch(spec)).rejects.toThrow("create_ack_lost");
		expect(f.reserveCreation.mock.calls[0][1]).toEqual({
			snapshotId: "snapshot-fixture",
			profile: "isolated",
		});
		f.api.getNamedSnapshot.mockResolvedValue({
			snapshot: { status: "ready", snapshotId: "different-snapshot" },
		});
		const changed = new BoatRuntime({
			api: f.api as unknown as BoatApi,
			org: "wallet-fixture",
			template: "global-template",
			templateSnapshotId: "different-snapshot",
		});
		await expect(changed.launch(spec)).rejects.toThrow(
			"creation_binding_drift",
		);
		expect(f.reserveCreation.mock.calls[0][0]).toBe(
			f.reserveCreation.mock.calls[1][0],
		);
		expect(f.api.create).toHaveBeenCalledOnce();
	});
	test("a new key is requested only after an allocated previous machine is confirmed gone", async () => {
		const f = fixture();
		let serial = 0;
		const reserve = vi.fn(async () => `persisted-generation-${++serial}`);
		const spec = launchSpec({
			reserveCreation: reserve,
			onAllocated: f.onAllocated,
		});
		await expect(f.runtime.launch(spec)).resolves.toBe("bx_fixture1");
		await expect(
			f.runtime.launch({ ...spec, previousHandle: "bx_fixture1" }),
		).resolves.toBe("bx_fixture1");
		expect(reserve).toHaveBeenCalledOnce();
		f.api.get.mockImplementation(
			async ({ sandboxId }: { sandboxId: string }) => {
				f.events.push(`get:${sandboxId}`);
				return {
					sandbox: {
						state: sandboxId === "bx_fixture1" ? "cancelled" : "ready",
						snapshotAvailable: true,
					},
				};
			},
		);
		await expect(
			f.runtime.launch({ ...spec, previousHandle: "bx_fixture1" }),
		).resolves.toBe("bx_fixture2");
		expect(reserve).toHaveBeenCalledTimes(2);
		expect(
			f.api.create.mock.calls.map(([request]) => request.idempotencyKey),
		).toEqual(["persisted-generation-1", "persisted-generation-2"]);
	});
	test("the installed SDK sends Idempotency-Key and lost HTTP create ACK produces one backend VM", async () => {
		const requests: { key: string | undefined; body: string }[] = [];
		const machines = new Map<string, string>();
		let lost = false;
		const server = createServer((request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", () => {
				let id = "bx_httpfixture";
				if (request.method === "POST") {
					const header = request.headers["idempotency-key"];
					const key = typeof header === "string" ? header : undefined;
					const body = Buffer.concat(chunks).toString("utf8");
					requests.push({ key, body });
					const identity = key ?? `unprotected-${requests.length}`;
					if (!machines.has(identity)) {
						machines.set(identity, `bx_httpfixture${machines.size + 1}`);
					}
					id = machines.get(identity)!;
					if (!lost) {
						lost = true;
						request.socket.destroy();
						return;
					}
				}
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(
					JSON.stringify({
						ok: true,
						type: "sandbox.info",
						sandbox: { id, state: "ready" },
					}),
				);
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		try {
			const address = server.address();
			if (!address || typeof address === "string") {
				throw new Error("Missing local fixture port");
			}
			const api = createBoatApi({
				apiKey: "synthetic-fixture-key",
				basePath: `http://127.0.0.1:${address.port}/api/v1`,
			});
			const runtime = new BoatRuntime({
				api,
				org: "wallet-fixture",
				template: "",
				templateSnapshotId: "",
				logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
			});
			const spec = launchSpec({
				reserveCreation: async () => "http-persisted-key",
				onAllocated: async () => undefined,
			});
			await expect(runtime.launch(spec)).rejects.toThrow();
			await expect(runtime.launch(spec)).resolves.toBe("bx_httpfixture1");
			expect(requests).toHaveLength(2);
			expect(requests.map((request) => request.key)).toEqual([
				"http-persisted-key",
				"http-persisted-key",
			]);
			expect(requests[0].body).toBe(requests[1].body);
			expect(JSON.parse(requests[0].body)).not.toHaveProperty("idempotencyKey");
			expect(machines.size).toBe(1);
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
	test("an allocated initializing VM is recovered on retry without minting another create key", async () => {
		const options = { notReady: true };
		const f = fixture(options);
		const spec = launchSpec({
			reserveCreation: f.reserveCreation,
			onAllocated: f.onAllocated,
		});
		await expect(f.runtime.launch(spec)).rejects.toThrow("entered state error");
		expect(f.onAllocated).toHaveBeenCalledWith("bx_fixture1");
		options.notReady = false;
		await expect(
			f.runtime.launch({ ...spec, previousHandle: "bx_fixture1" }),
		).resolves.toBe("bx_fixture1");
		expect(f.reserveCreation).toHaveBeenCalledOnce();
		expect(f.api.create).toHaveBeenCalledOnce();
		expect(f.api.deleteSandbox).not.toHaveBeenCalled();
	});
	test("a direct legacy caller without an allocation receipt can clean up its confirmed new failed VM", async () => {
		const f = fixture({ notReady: true });
		await expect(
			f.runtime.launch(launchSpec({ reserveCreation: f.reserveCreation })),
		).rejects.toThrow("entered state error");
		expect(f.onAllocated).not.toHaveBeenCalled();
		expect(f.api.deleteSandbox).toHaveBeenCalledWith({
			sandboxId: "bx_fixture1",
			xAsciiConfirmDelete: "bx_fixture1",
		});
	});
	test("profile binding drift holds even when the actual provider wire payload is unchanged", async () => {
		const f = fixture({ loseAck: true });
		const spec = launchSpec({
			reserveCreation: f.reserveCreation,
			onAllocated: f.onAllocated,
		});
		await expect(f.runtime.launch(spec)).rejects.toThrow("create_ack_lost");
		await expect(
			f.runtime.launch({ ...spec, capabilityProfile: "isolated" }),
		).rejects.toThrow("creation_binding_drift");
		expect(f.reserveCreation.mock.calls[0][0]).toBe(
			f.reserveCreation.mock.calls[1][0],
		);
		expect(f.api.create).toHaveBeenCalledOnce();
	});
}
describe("persisted Boat create reservations", persistedCreateTests);
