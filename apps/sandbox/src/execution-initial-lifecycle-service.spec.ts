/* eslint-disable @typescript-eslint/no-dynamic-delete -- Restore every explicitly pinned fixture env key, never inherited service targets. */
import { createPrivateKey, createHash, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { ResponseError } from "@boatdev/sdk";
import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";

import {
	executionCanonicalHash,
	executionSignedBytes,
	signControllerReadyEvidence,
	executionAllocationRecordSchema,
	executionAttemptRecordSchema,
	trustedExecutionIssuerSchema,
	deriveInitialExecutionAdmission,
} from "@meetploy/sandbox-core";
import { assertExecutionInitialJournalTransition } from "@meetploy/sandbox-core/initial-journal";
import {
	signExecutionInitialLifecycleRequest,
	executionInitialLifecycleRequestHash,
} from "@meetploy/sandbox-core/initial-lifecycle";
import {
	signExecutionInitialStateResponse,
	executionInitialStateRequestHash,
} from "@meetploy/sandbox-core/initial-state";

import { EXECUTION_CONTROLLER_HELPER_SHA256 } from "./execution-controller-install.js";
import { executionInitialSupervisorSha256 } from "./execution-initial-supervisor.js";
import { executionLedgerStore as initialTestStore } from "./execution-ledger-store.js";
import { assertNativeResourceOwnerGrowth as initialNativeGrowth } from "./execution-resource-owner-preflight.js";

import type { createPrivateExecutionInitialLifecycleService as Factory } from "./execution-initial-lifecycle-service.js";
import type {
	ExecutionInitialLifecycleRequest,
	ExecutionInitialLifecycleResponse,
	ExecutionInitialLifecycleExpected,
	ExecutionInitialLifecycleCarrier,
	ExecutionInitialLifecycleConfig,
} from "@meetploy/sandbox-core/initial-lifecycle";

vi.mock("./execution-original-native-scope.js", () => ({
	assertOriginalNativeHandleScope: vi.fn(async () => undefined),
}));

vi.mock("./execution-resource-owner-preflight.js", () => ({
	assertNativeResourceOwnerGrowth: vi.fn(async () => undefined),
}));

const state = vi.hoisted(() => ({
	row: undefined as any,
	allocation: undefined as any,
	issuer: undefined as any,
	fixture: undefined as any,
	lock: false,
	api: undefined as any,
	middleware: undefined as any,
	writes: 0,
	commands: [] as string[],
	failWrite: false,
	sourceDenied: false,
	deleteCalls: 0,
	sourceStart: undefined as any,
}));
vi.mock("./execution-ledger-store.js", () => ({
	executionLedgerStore: {
		issuer: async () => structuredClone(state.issuer),
		allocation: async () => structuredClone(state.allocation),
		attempt: async () => structuredClone(state.row),
		assertAllocationLock() {
			if (!state.lock) {
				throw Error("actual test lock absent");
			}
		},
		async withAllocationLock(_scope: unknown, run: () => Promise<unknown>) {
			if (state.lock) {
				throw Error("nested test lock");
			}
			state.lock = true;
			try {
				return await run();
			} finally {
				state.lock = false;
			}
		},
		async updateAttempt(
			_scope: unknown,
			revision: number,
			next: unknown,
			fresh?: () => void,
		) {
			if (!state.lock || state.row.casRevision !== revision) {
				throw Error("actual test CAS");
			}
			fresh?.();
			const parsed = executionAttemptRecordSchema.parse(next);
			assertExecutionInitialJournalTransition(state.row, parsed);
			state.row = structuredClone(parsed);
			fresh?.();
		},
	},
}));
vi.mock("./execution-allocation-service.js", () => ({
	createPrivatePlatformExecutionProvisioner: () => ({
		async provision() {
			state.row = executionAttemptRecordSchema.parse({
				...state.row,
				providerHandle: "bx_PUBLICinitial",
				status: "controller-ready",
				casRevision: state.row.casRevision + 1,
				journal: {
					...state.row.journal,
					controllerReadyEvidence: state.fixture.ready,
					slots: {
						create: {
							requestHash: "a".repeat(64),
							idempotencyKey: "PUBLIC-create",
							state: "committed",
						},
						"controller-install": {
							requestHash: "b".repeat(64),
							idempotencyKey: "PUBLIC-install",
							state: "committed",
							receiptId: state.fixture.ready.subject.controllerRegistrationId,
							evidenceHash: executionCanonicalHash(
								"controller-ready-evidence",
								state.fixture.ready,
							),
						},
					},
				},
			});
			return state.fixture.ready;
		},
	}),
}));
const oldEnv: Record<string, string | undefined> = {};
let createService: typeof Factory;
function unsigned<T extends { signature: string }>(value: T) {
	const { signature: _signature, ...body } = value;
	return body;
}
function request(
	action: "provision" | "start" | "read" | "stop",
	preStart = false,
) {
	const f = state.fixture,
		original = f.request(action, preStart);
	const start = signExecutionInitialLifecycleRequest(
		{ ...unsigned(f.start), initial: f.initial },
		f.backendPrivate,
	);
	return signExecutionInitialLifecycleRequest(
		{
			...unsigned(original),
			initial: f.initial,
			...(["read", "stop"].includes(action)
				? {
						originalStartCommitment: preStart
							? null
							: {
									requestHash: executionInitialLifecycleRequestHash(start),
									configSha256: f.configSha256,
									configByteLength: f.configByteLength,
								},
					}
				: {}),
		},
		f.backendPrivate,
	);
}
function web(value: unknown) {
	return new Request("https://host.invalid/execution-backends/initial", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: executionSignedBytes(value).toString("utf8"),
	});
}
function setup() {
	vi.mocked(initialNativeGrowth).mockClear();
	Object.assign(initialTestStore, {
		assertResourceOwnerGrant: async () => undefined,
	});
	for (const [key, value] of Object.entries({
		BOAT_BASE_URL: "http://127.0.0.1:9/api/v1",
		BOAT_API_KEY: "PUBLIC-unused",
	})) {
		if (!Object.hasOwn(oldEnv, key)) {
			oldEnv[key] = process.env[key];
		}
		process.env[key] = value;
	}
	const f = initialLifecycleFixture();
	f.initial.registrationReceiptId =
		f.initial.subject.originalAdmissionReceiptId;
	const ready = signControllerReadyEvidence(
		{
			...unsigned(f.ready),
			platformControllerSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
			subject: {
				...f.ready.subject,
				physicalSandboxId: "_ploy:private-execution:v2:PUBLIC-physical",
				rootBootId: "11111111-1111-4111-8111-111111111111",
				controllerInstanceId: "22222222-2222-4222-8222-222222222222",
			},
		},
		f.evidencePrivate,
	);
	state.fixture = { ...f, ready };
	state.writes = 0;
	state.commands = [];
	state.failWrite = false;
	state.sourceDenied = false;
	state.deleteCalls = 0;
	state.sourceStart = undefined;
	const sourceKey = f.trust.keys.find(
		(key) => key.role === "backend-response",
	)!;
	state.issuer = trustedExecutionIssuerSchema.parse({
		id: f.trust.allocationIssuerId,
		organizationId: f.trust.organizationId,
		projectId: f.trust.projectId,
		trustedBackendOwnerId: f.trust.trustedBackendOwnerId,
		backendPrincipalId: f.trust.backendPrincipalId,
		backendDeploymentId: f.trust.backendDeploymentId,
		issuerRevision: 1,
		keyRevision: 1,
		publicKey: sourceKey.publicKey,
		certifiedResourceOwnerScopeHash: f.trust.delegationHash,
		status: "active",
		publicMetadata: {
			schemaVersion: 2,
			backendOrigin: f.config.apiUrl,
			delegationHash: f.trust.delegationHash,
			keys: f.trust.keys,
			requestKeyId: "PUBLIC-platform",
			requestPrivateKeyRef: "PUBLIC-server-key",
		},
	});
	process.env.PLOY_EXECUTION_REQUEST_SIGNERS_JSON = JSON.stringify({
		"PUBLIC-server-key": f.platformPrivate,
	});
	const s = f.initial.subject;
	state.allocation = executionAllocationRecordSchema.parse({
		id: s.allocationId,
		issuerId: s.allocationIssuerId,
		organizationId: s.organizationId,
		projectId: s.projectId,
		trustedBackendOwnerId: s.trustedBackendOwnerId,
		taskOwnerId: s.taskOwnerId,
		tenantId: s.tenantId,
		taskId: s.taskId,
		logicalSandboxId: f.derived.descriptor.actor.logicalSandboxId,
		issuerRevisionAtAdmission: 1,
		issuerKeyRevisionAtAdmission: 1,
		parentContentHash: s.parentContentHash,
		parentContentRevision: s.parentContentRevision,
		binding: {
			schemaVersion: 2,
			initial: s,
			logicalSandboxId: f.derived.descriptor.actor.logicalSandboxId,
			issuerRevisionAtAdmission: 1,
			issuerKeyRevisionAtAdmission: 1,
		},
		originalExecutionExpiresAt: s.executionExpiresAt,
		currentAttemptId: s.attemptId,
		casRevision: 1,
		status: "open",
	});
	state.row = executionAttemptRecordSchema.parse({
		id: s.attemptId,
		allocationId: s.allocationId,
		organizationId: s.organizationId,
		projectId: s.projectId,
		sandboxId: "PUBLIC-row",
		physicalSandboxId: ready.subject.physicalSandboxId,
		epoch: 1,
		bootId: s.bootId,
		assignedScopeHash: ready.subject.assignedScopeHash,
		requestHash: "a".repeat(64),
		idempotencyKey: "PUBLIC-create",
		provider: "boat",
		providerHandle: null,
		active: true,
		casRevision: 1,
		status: "reserved",
		binding: {
			schemaVersion: 2,
			source: s,
			physicalSandboxId: ready.subject.physicalSandboxId,
			assignedScopeHash: ready.subject.assignedScopeHash,
			platformControllerSha256: EXECUTION_CONTROLLER_HELPER_SHA256,
		},
		journal: { schemaVersion: 2, slots: {}, chunks: [] },
	});
	vi.spyOn(Date, "now").mockReturnValue(f.at + 10);
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: unknown, init: RequestInit) => {
			if (state.sourceDenied) {
				return new Response("denied", { status: 409 });
			}
			const query = JSON.parse(String(init.body)),
				originalStart = state.sourceStart ?? request("start");
			const facts = {
				initial: f.initial,
				initialAgentHash: f.initialAgentHash,
				apiUrl: f.config.apiUrl,
				publicSource: f.config.initialExecution.publicSource,
				authorization: f.authorization,
				phase: query.intent === "provision" ? "registered" : "starting",
				startingCommitment:
					query.intent === "provision"
						? null
						: {
								requestHash:
									executionInitialLifecycleRequestHash(originalStart),
								configSha256: f.configSha256,
								configByteLength: f.configByteLength,
							},
			};
			const response = signExecutionInitialStateResponse(
				{
					version: 1,
					authorityClass: "backend-initial-state-response",
					purpose: "execution-initial",
					audience: "ploy:execution-initial-state:v1",
					issuerId: f.trust.allocationIssuerId,
					issuerRevision: 1,
					keyId: "PUBLIC-backend",
					keyRevision: 1,
					registryRevision: 1,
					request: query,
					requestHash: executionInitialStateRequestHash(query),
					nonce: query.nonce,
					issuedAt: Date.now(),
					expiresAt: query.expiresAt,
					facts,
				},
				f.backendPrivate,
			);
			return Response.json(response);
		}),
	);
	const bindingsName = "PLOY_EXECUTION_REQUEST_SIGNER_BINDINGS_JSON";
	if (!Object.hasOwn(oldEnv, bindingsName)) {
		oldEnv[bindingsName] = process.env[bindingsName];
	}
	const requestKey = state.issuer.publicMetadata.keys.find(
		(key: any) => key.role === "platform-request",
	);
	const { publicKey, ...publicIdentity } = requestKey;
	process.env[bindingsName] = JSON.stringify({
		version: 1,
		bindings: [
			{
				bindingId: "PUBLIC-initial-request",
				bindingRevision: 1,
				requestPrivateKeyRef: state.issuer.publicMetadata.requestPrivateKeyRef,
				scope: {
					organizationId: state.issuer.organizationId,
					projectId: state.issuer.projectId,
					trustedBackendOwnerId: state.issuer.trustedBackendOwnerId,
					backendPrincipalId: state.issuer.backendPrincipalId,
					backendDeploymentId: state.issuer.backendDeploymentId,
				},
				key: {
					...publicIdentity,
					publicKeySha256: createHash("sha256")
						.update(
							createPublicKey(publicKey).export({
								type: "spki",
								format: "der",
							}),
						)
						.digest("hex"),
				},
			},
		],
	});
}
beforeAll(async () => {
	const pins: Record<string, string> = {
		DATABASE_URL: "postgres://PUBLIC:PUBLIC@127.0.0.1:9/unused",
		REDIS_URL: "redis://127.0.0.1:9",
	};
	for (const family of ["EDGE_REDIS", "REDIS", "REDIS_STREAMS"]) {
		for (const [key, value] of Object.entries({
			HOST: "127.0.0.1",
			PORT: "9",
			PASSWORD: "PUBLIC-unused",
		})) {
			pins[`${family}_${key}`] = value;
		}
	}
	pins.PLOY_EXECUTION_REQUEST_SIGNERS_JSON = "{}";
	for (const [key, value] of Object.entries(pins)) {
		oldEnv[key] = process.env[key];
		process.env[key] = value;
	}
	const boat = await import("./boat-runtime.js");
	vi.spyOn(boat, "createBoatApi").mockImplementation(() => state.api);
	createService = (await import("./execution-initial-lifecycle-service.js"))
		.createPrivateExecutionInitialLifecycleService;
});
beforeEach(() => {
	vi.restoreAllMocks();
	setup();
	const pre = async () => {
		if (state.middleware) {
			await state.middleware({ url: "https://provider.invalid/api", init: {} });
		}
	};
	state.api = {
		withPreMiddleware(callback: unknown) {
			state.middleware = callback;
			return this;
		},
		async command(input: any) {
			await pre();
			const command = input.commandRequest.command as string;
			state.commands.push(command);
			if (command.includes("/execution-controller/controller.mjs observe")) {
				const json = command.match(/'(\{.*\})'/)?.[1];
				const value = JSON.parse(json!);
				return {
					stdout: JSON.stringify({
						...value,
						state: "controller-ready",
						pid: 1234,
						processStart: "99",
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
					stderr: "",
					success: true,
					exitCode: 0,
				};
			}
			const encoded = command.match(/'([A-Za-z0-9_-]+)'$/)?.[1];
			if (!encoded) {
				throw Error("public input missing");
			}
			const value = JSON.parse(Buffer.from(encoded, "base64url").toString());
			const phase =
				value.operation === "reserve"
					? "reserved"
					: value.operation === "install"
						? "installed"
						: "started";
			return {
				stdout: JSON.stringify({
					version: 1,
					sourceSha256: executionInitialSupervisorSha256,
					operation: value.operation,
					startId: value.startId,
					requestHash: value.requestHash,
					initialDescriptorHash: value.initialDescriptorHash,
					actor: value.actor,
					initialAgentHash: value.initialAgentHash,
					runtimeSha256: value.runtimeSha256,
					configSha256: phase === "reserved" ? null : value.configSha256,
					challenge: value.challenge,
					issuedAt: value.issuedAt,
					expiresAt: value.expiresAt,
					observedAt: Date.now(),
					phase,
					process:
						phase === "started"
							? { pid: 1234, startTicks: "99", pgid: 1234 }
							: null,
				}),
				stderr: "",
				success: true,
				exitCode: 0,
			};
		},
		async writeFile(input: any) {
			await pre();
			state.writes++;
			if (state.failWrite) {
				throw new ResponseError(
					Response.json(
						{
							code: "sandbox_direct_failed",
							error: { details: { retryable: true } },
						},
						{ status: 502 },
					),
				);
			}
			return {
				ok: true,
				success: true,
				type: "file.written",
				path: input.fileWriteRequest.path,
				encoding: input.fileWriteRequest.encoding,
				size: Buffer.byteLength(
					input.fileWriteRequest.content,
					input.fileWriteRequest.encoding,
				),
			};
		},
		async deleteSandbox() {
			await pre();
			state.deleteCalls++;
			return { operation: { id: "PUBLIC-delete" } };
		},
		async getDeletionOperation() {
			await pre();
			return {
				operation: {
					id: "PUBLIC-delete",
					kind: "sandbox",
					targetId: "bx_PUBLICinitial",
					status: "completed",
					completedAt: new Date(Date.now()),
				},
			};
		},
	};
});
afterAll(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	for (const [key, value] of Object.entries(oldEnv)) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
});
async function provisions(service: ReturnType<typeof createService>) {
	const original = state.api.command;
	state.api.command = async (input: any) => {
		const result = await original(input);
		if (
			input.commandRequest.command.includes(
				"/execution-controller/controller.mjs observe",
			)
		) {
			const data = JSON.parse(result.stdout);
			// The actual controller echoes challenge but not challengeIssuedAt.
			delete data.challengeIssuedAt;
			return { ...result, stdout: JSON.stringify(data) };
		}
		return result;
	};
	const response = await service.handle(web({ request: request("provision") }));
	expect(response.status).toBe(200);
	const value = await response.json();
	expect(value.result.state).toBe("controller-ready");
	return value;
}
test("actual closed constructor rejects injected arguments and wires authenticated known-scope provision", async () => {
	expect(() =>
		Reflect.apply(createService, undefined, [{ owner: true }]),
	).toThrow();
	const service = createService();
	await provisions(service);
	expect(state.row.journal.initialLifecycle.provision.state).toBe("committed");
});
test("first retryable SDK config failure dispatches once, taints and never resends/replays", async () => {
	const service = createService();
	await provisions(service);
	state.failWrite = true;
	const start = request("start"),
		response = await service.handle(
			web({ request: start, config: state.fixture.configBytes }),
		);
	expect(response.status).toBe(200);
	expect((await response.json()).result.state).toBe("unknown");
	expect(state.writes).toBe(1);
	expect(state.row.journal.initialLifecycle.start.state).toBe("tainted");
	await service.handle(
		web({ request: start, config: state.fixture.configBytes }),
	);
	expect(state.writes).toBe(1);
	expect(
		state.commands.some((command) =>
			command.includes(state.fixture.config.token),
		),
	).toBe(false);
});
test("successful startup binds cleanup observation and duplicate START cannot taint an existing owner", async () => {
	const service = createService();
	await provisions(service);
	const start = request("start"),
		response = await service.handle(
			web({ request: start, config: state.fixture.configBytes }),
		);
	expect(response.status).toBe(200);
	const result = await response.json();
	expect(result.result.state).toBe("supervisor-running");
	expect(state.writes).toBe(1);
	const before = structuredClone(state.row);
	await service.handle(
		web({ request: start, config: state.fixture.configBytes }),
	);
	expect(state.row).toEqual(before);
	expect(state.writes).toBe(1);
});
test("STOP survives Source funding denial and confirms only exact original provider completion", async () => {
	const service = createService();
	await provisions(service);
	state.sourceDenied = true;
	const response = await service.handle(
		web({ request: request("stop", true) }),
	);
	expect(response.status).toBe(200);
	expect((await response.json()).result.state).toBe("teardown-confirmed");
	expect(state.deleteCalls).toBe(1);
	expect(state.row.status).toBe("erased");
});

beforeEach(async function installOwnedTestApi() {
	const boat = await import("./boat-runtime.js");
	vi.spyOn(boat, "createBoatApi").mockImplementation(() => state.api);
});

test.each(["head", "closed", "held", "erasing", "erased", "inactive"])(
	"START denies changed original %s before any SDK or start-slot admission",
	changedOriginalCannotStart,
);

async function changedOriginalCannotStart(mode: string) {
	const service = createService();
	await provisions(service);
	if (mode === "head") {
		state.allocation.currentAttemptId = "PUBLIC-other-attempt";
	}
	if (mode === "closed" || mode === "held") {
		state.allocation.status = mode;
	}
	if (mode === "erasing") {
		state.row.status = "erasing";
	}
	if (mode === "erased") {
		state.row.status = "erased";
		state.row.active = false;
	}
	if (mode === "inactive") {
		state.row.active = false;
	}
	const commands = state.commands.length;
	const response = await service.handle(
		web({ request: request("start"), config: state.fixture.configBytes }),
	);
	expect(response.status).toBe(200);
	expect((await response.json()).result.state).toBe("unavailable");
	expect(state.commands).toHaveLength(commands);
	expect(state.writes).toBe(0);
	expect(state.row.journal.initialLifecycle.start).toBeUndefined();
}

test(
	"CURRENT INITIAL retains one original250ms monotonic budget across delayed headers and body with a frozen wall clock",
	oneOriginalQueryBudget,
);

async function oneOriginalQueryBudget() {
	const service = createService();
	await provisions(service);
	const f = state.fixture,
		start = signExecutionInitialLifecycleRequest(
			{ ...unsigned(request("start")), expiresAt: f.at + 30000 },
			f.backendPrivate,
		);
	state.sourceStart = start;
	const original = globalThis.fetch;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: any, init: any) => {
			const response = await original(url, init);
			const bytes = new Uint8Array(await response.arrayBuffer());
			await delay(180);
			let cancelled = false;
			return new Response(
				new ReadableStream({
					async start(controller) {
						await delay(180);
						if (!cancelled) {
							controller.enqueue(bytes);
							controller.close();
						}
					},
					cancel() {
						cancelled = true;
					},
				}),
				{ status: 200 },
			);
		}),
	);
	const count = state.commands.length;
	const response = await service.handle(
		web({ request: start, config: f.configBytes }),
	);
	expect(response.status).toBe(200);
	expect((await response.json()).result.state).toBe("unavailable");
	expect(state.commands).toHaveLength(count);
	expect(state.writes).toBe(0);
	expect(state.row.journal.initialLifecycle.start).toBeUndefined();
}
function initialLifecycleFixture() {
	const data = JSON.parse(
		readFileSync(
			new URL(
				"../../../packages/sandbox-core/src/execution-initial-lifecycle.vectors.json",
				import.meta.url,
			),
			"utf8",
		),
	) as {
		cases: Array<{
			name: string;
			request: ExecutionInitialLifecycleRequest;
			response: ExecutionInitialLifecycleResponse;
			expected: ExecutionInitialLifecycleExpected;
			carrier: ExecutionInitialLifecycleCarrier;
		}>;
	};
	const find = (name: string) => {
		const value = data.cases.find((row) => row.name === name);
		if (!value) {
			throw Error("PUBLIC vector missing");
		}
		return structuredClone(value);
	};
	const start = find("start"),
		provision = find("provision");
	if (
		start.request.action !== "start" ||
		!("config" in start.carrier) ||
		provision.request.action !== "provision" ||
		provision.response.action !== "provision" ||
		provision.response.result.state !== "controller-ready"
	) {
		throw Error("PUBLIC vector kind");
	}
	const key = (seed: number) =>
		createPrivateKey({
			key: Buffer.concat([
				Buffer.from("302e020100300506032b657004220420", "hex"),
				Buffer.alloc(32, seed),
			]),
			format: "der",
			type: "pkcs8",
		})
			.export({ type: "pkcs8", format: "pem" })
			.toString();
	// Same PUBLIC SYNTHETIC deterministic seeds as the approved golden producer; never enroll.
	const config = JSON.parse(
		start.carrier.config,
	) as ExecutionInitialLifecycleConfig;
	return {
		start: start.request,
		initial: start.request.initial,
		trust: start.expected.trust,
		authorization: start.request.authorization,
		initialAgentHash: start.request.initialAgentHash,
		config,
		configBytes: start.carrier.config,
		configSha256: start.request.configSha256,
		configByteLength: start.request.configByteLength,
		at: start.request.issuedAt,
		ready: provision.response.result.controllerReadyEvidence,
		derived: deriveInitialExecutionAdmission(provision.request.descriptor),
		backendPrivate: key(0x31),
		platformPrivate: key(0x32),
		evidencePrivate: key(0x33),
		request: (action: string, preStart = false) =>
			find(`${action}${preStart ? "-pre-start" : ""}`).request,
	};
}
async function handlerIssuerDeadline() {
	const service = createService();
	await provisions(service);
	const f = state.fixture,
		start = signExecutionInitialLifecycleRequest(
			{ ...unsigned(request("start")), expiresAt: f.at + 160 },
			f.backendPrivate,
		);
	state.sourceStart = start;
	const store = (await import("./execution-ledger-store.js"))
		.executionLedgerStore;
	let release!: (value: typeof state.issuer) => void;
	vi.spyOn(store, "issuer").mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				release = resolve;
			}),
	);
	const commands = state.commands.length;
	const result = await Promise.race([
		service.handle(web({ request: start, config: f.configBytes })),
		delay(600).then(() => undefined),
	]);
	expect(result).toBeInstanceOf(Response);
	expect(result?.status).toBe(503);
	expect(state.commands).toHaveLength(commands);
	expect(state.writes).toBe(0);
	release(state.issuer);
	await delay(30);
	expect(state.commands).toHaveLength(commands);
	expect(state.row.journal.initialLifecycle.start).toBeUndefined();
}
async function handlerHeldSqlDeadline() {
	const service = createService();
	await provisions(service);
	const f = state.fixture,
		start = signExecutionInitialLifecycleRequest(
			{ ...unsigned(request("start")), expiresAt: f.at + 160 },
			f.backendPrivate,
		);
	state.sourceStart = start;
	const store = (await import("./execution-ledger-store.js"))
		.executionLedgerStore;
	let release!: (value: typeof state.row) => void;
	vi.spyOn(store, "attempt").mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				release = resolve;
			}),
	);
	const commands = state.commands.length;
	const result = await Promise.race([
		service.handle(web({ request: start, config: f.configBytes })),
		delay(600).then(() => undefined),
	]);
	expect(result).toBeInstanceOf(Response);
	expect(result?.status).toBe(503);
	expect(state.lock).toBe(true); // watchdog must not release/adopt the still-active callback lease
	expect(state.writes).toBe(0);
	release(structuredClone(state.row));
	await delay(30);
	expect(state.lock).toBe(false);
	expect(state.commands).toHaveLength(commands);
	expect(state.row.journal.initialLifecycle.start).toBeUndefined();
}

test(
	"whole handler expires an unresolved issuer without late dispatch or retaining a usable frame",
	handlerIssuerDeadline,
);
test(
	"whole handler expires held SQL without releasing or adopting its live lease",
	handlerHeldSqlDeadline,
);
test(
	"client abort invalidates an unresolved request before late source or provider dispatch",
	handlerClientAbort,
);

async function handlerClientAbort() {
	const service = createService();
	await provisions(service);
	const f = state.fixture,
		start = request("start"),
		store = (await import("./execution-ledger-store.js")).executionLedgerStore;
	let release!: (value: typeof state.issuer) => void;
	vi.spyOn(store, "issuer").mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				release = resolve;
			}),
	);
	const controller = new AbortController(),
		req = new Request(web({ request: start, config: f.configBytes }), {
			signal: controller.signal,
		});
	const pending = service.handle(req);
	await delay(20);
	controller.abort();
	const result = await Promise.race([
		pending,
		delay(600).then(() => undefined),
	]);
	expect(result).toBeInstanceOf(Response);
	expect(result?.status).toBe(503);
	release(state.issuer);
	await delay(30);
	expect(state.writes).toBe(0);
	expect(state.row.journal.initialLifecycle.start).toBeUndefined();
}

test(
	"a source witness expiring during actual SDK method lookup cannot dispatch private config",
	witnessExpiresDuringSdkLookup,
);

async function witnessExpiresDuringSdkLookup() {
	const service = createService();
	await provisions(service);
	const f = state.fixture,
		write = state.api.writeFile;
	Object.defineProperty(state.api, "writeFile", {
		configurable: true,
		get() {
			vi.spyOn(Date, "now").mockReturnValue(f.at + 261);
			return write;
		},
	});
	const response = await service.handle(
		web({ request: request("start"), config: f.configBytes }),
	);
	expect(response.status).toBe(200);
	expect((await response.json()).result.state).toBe("unknown");
	expect(state.writes).toBe(0);
	expect(state.row.journal.initialLifecycle.start.state).toBe("tainted");
}

test(
	"an aborted duplicate pre-frame lookup cannot poison the committed original RAM owner",
	duplicateAbortPreservesActiveOwner,
);

async function duplicateAbortPreservesActiveOwner() {
	const service = createService();
	await provisions(service);
	const f = state.fixture,
		start = request("start");
	const started = await service.handle(
		web({ request: start, config: f.configBytes }),
	);
	expect((await started.json()).result.state).toBe("supervisor-running");
	const before = structuredClone(state.row),
		writes = state.writes;
	const store = (await import("./execution-ledger-store.js"))
		.executionLedgerStore;
	let release!: (value: typeof state.issuer) => void;
	vi.spyOn(store, "issuer").mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				release = resolve;
			}),
	);
	const controller = new AbortController();
	const pending = service.handle(
		new Request(web({ request: start, config: f.configBytes }), {
			signal: controller.signal,
		}),
	);
	await delay(20);
	controller.abort();
	expect((await pending).status).toBe(503);
	release(state.issuer);
	await delay(30);
	expect(state.row).toEqual(before);
	expect(state.writes).toBe(writes);
	const read = await service.handle(web({ request: request("read") }));
	expect((await read.json()).result.state).toBe("supervisor-running");
}
beforeDeliveryContextTests();

async function exerciseUnacknowledgedInitialConfig(variant: string) {
	const service = createService();
	await provisions(service);
	const original = state.api.writeFile;
	let configWrites = 0;
	vi.spyOn(state.api, "writeFile").mockImplementation(async (input: any) => {
		const value = await original(input);
		if (!input.fileWriteRequest.path.endsWith("/0.json")) {
			return value;
		}
		configWrites++;
		if (variant === "negative") {
			return { ...value, ok: false, success: false };
		}
		if (variant === "missing") {
			return undefined;
		}
		if (variant === "wrong-type") {
			return { ...value, type: "file.read" };
		}
		if (variant === "wrong-path") {
			return { ...value, path: "/other" };
		}
		if (variant === "wrong-encoding") {
			return { ...value, encoding: "base64" };
		}
		if (variant === "wrong-size") {
			return { ...value, size: value.size + 1 };
		}
		if (variant === "inherited") {
			return Object.create(value);
		}
		return Object.defineProperty(value, "success", {
			get() {
				throw Error("PUBLIC-SYNTHETIC-UNTRUSTED-ACK");
			},
		});
	});
	const start = request("start"),
		config = state.fixture.configBytes;
	const response = await service.handle(web({ request: start, config }));
	expect(response.status).toBe(200);
	const result = await response.json();
	expect(result.result.state).toBe("unknown");
	expect(state.row.journal.initialLifecycle.start.state).toBe("tainted");
	expect(configWrites).toBe(1);
	expect(state.writes).toBe(1);
	const operations = state.commands.flatMap((command) => {
		const encoded = command.match(/'([A-Za-z0-9_-]+)'$/)?.[1];
		if (!encoded) {
			return [];
		}
		try {
			return [
				JSON.parse(Buffer.from(encoded, "base64url").toString()).operation,
			];
		} catch {
			return [];
		}
	});
	expect(operations).not.toContain("install");
	expect(operations).not.toContain("start");
	expect(JSON.stringify(result)).not.toContain(state.fixture.config.token);
	await service.handle(web({ request: start, config }));
	expect(configWrites).toBe(1);
	expect(state.writes).toBe(1);
}
test.each([
	"negative",
	"missing",
	"wrong-type",
	"wrong-path",
	"wrong-encoding",
	"wrong-size",
	"inherited",
	"getter",
])(
	"INITIAL config %s acknowledgement taints before install/start without retry or replay",
	unacknowledgedInitialConfigCannotStart,
);

function beforeDeliveryContextTests() {
	for (const action of ["read", "stop"] as const) {
		test(`undelivered intended START permits original-resource ${action} without accepting a slot`, async () => {
			const service = createService();
			await provisions(service);
			const response = await service.handle(web({ request: request(action) }));
			expect(response.status).toBe(200);
			const body = await response.json();
			expect(body.result.state).toBe(
				action === "read" ? "not-started" : "teardown-confirmed",
			);
			expect(body.originalStartCommitment).toBeNull();
			expect(state.row.journal.initialLifecycle.start).toBeUndefined();
			expect(state.writes).toBe(0);
		});
	}
	test("late intended START after original-resource STOP never creates a slot or dispatches config", async () => {
		const service = createService();
		await provisions(service);
		const stopped = await service.handle(web({ request: request("stop") }));
		expect((await stopped.json()).result.state).toBe("teardown-confirmed");
		const before = structuredClone(state.row),
			commands = state.commands.length;
		const response = await service.handle(
			web({ request: request("start"), config: state.fixture.configBytes }),
		);
		expect(response.status).toBe(200);
		expect((await response.json()).result.state).toBe("unavailable");
		expect(state.row).toEqual(before);
		expect(state.row.journal.initialLifecycle.start).toBeUndefined();
		expect(state.writes).toBe(0);
		expect(state.commands).toHaveLength(commands);
		expect(state.deleteCalls).toBe(1);
	});
}
async function withInitialAckStateClock(run: () => Promise<void>) {
	// ACK state-transition oracle only; original real-clock deadline tests stay unchanged.
	vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
	const deadlines: number[] = [];
	const timeout = vi
		.spyOn(AbortSignal, "timeout")
		.mockImplementation((milliseconds) => {
			deadlines.push(milliseconds);
			const controller = new AbortController();
			setTimeout(
				() =>
					controller.abort(
						new DOMException("Logical deadline expired", "TimeoutError"),
					),
				milliseconds,
			);
			return controller.signal;
		});
	try {
		await run();
		expect(deadlines).toContain(250);
	} finally {
		timeout.mockRestore();
		vi.clearAllTimers();
		vi.useRealTimers();
	}
}
async function unacknowledgedInitialConfigCannotStart(variant: string) {
	await withInitialAckStateClock(() =>
		exerciseUnacknowledgedInitialConfig(variant),
	);
}
test(
	"INITIAL ACK logical clock still denies config delivery at the original250ms witness deadline",
	initialAckLogicalDeadlineCanary,
);
async function initialAckLogicalDeadlineCanary() {
	await withInitialAckStateClock(async () => {
		const service = createService();
		await provisions(service);
		const descriptor = Object.getOwnPropertyDescriptor(state.api, "writeFile")!;
		let lookups = 0;
		Object.defineProperty(state.api, "writeFile", {
			configurable: true,
			get() {
				lookups++;
				// Expire the witness during method lookup, before the required pre-dispatch assertion.
				vi.advanceTimersByTime(250);
				return descriptor.value;
			},
		});
		try {
			const response = await service.handle(
				web({ request: request("start"), config: state.fixture.configBytes }),
			);
			expect(response.status).toBe(200);
			expect((await response.json()).result.state).toBe("unknown");
			expect(lookups).toBe(1);
			expect(state.writes).toBe(0);
			expect(state.row.journal.initialLifecycle.start.state).toBe("tainted");
		} finally {
			Object.defineProperty(state.api, "writeFile", descriptor);
		}
	});
}
test(
	"INITIAL config valid typed utf8 acknowledgement starts exactly once and repeated START cannot rewrite or replay",
	validInitialConfigAckStartsExactlyOnce,
);
async function validInitialConfigAckStartsExactlyOnce() {
	await withInitialAckStateClock(async () => {
		const service = createService();
		await provisions(service);
		const original = state.api.writeFile;
		let privateWrites = 0;
		vi.spyOn(state.api, "writeFile").mockImplementation(async (input: any) => {
			const result = await original(input);
			if (input.fileWriteRequest.path.endsWith("/0.json")) {
				privateWrites++;
				expect(input.fileWriteRequest.encoding).toBe("utf8");
				expect(result.size).toBe(
					Buffer.byteLength(state.fixture.configBytes, "utf8"),
				);
			}
			return result;
		});
		const start = request("start"),
			config = state.fixture.configBytes;
		const first = await service.handle(web({ request: start, config }));
		expect(first.status).toBe(200);
		expect((await first.json()).result.state).toBe("supervisor-running");
		const operations = () =>
			state.commands.flatMap((command) => {
				const encoded = command.match(/'([A-Za-z0-9_-]+)'$/)?.[1];
				if (!encoded) {
					return [];
				}
				try {
					return [
						JSON.parse(Buffer.from(encoded, "base64url").toString()).operation,
					];
				} catch {
					return [];
				}
			});
		expect(privateWrites).toBe(1);
		expect(initialNativeGrowth).toHaveBeenCalledTimes(1);
		expect(initialNativeGrowth).toHaveBeenCalledWith(
			{
				organizationId: state.fixture.initial.subject.organizationId,
				projectId: state.fixture.initial.subject.projectId,
				allocationId: state.fixture.initial.subject.allocationId,
			},
			state.fixture.initial.subject.attemptId,
		);
		expect(
			operations().filter((operation) => operation === "install"),
		).toHaveLength(1);
		expect(
			operations().filter((operation) => operation === "start"),
		).toHaveLength(1);
		const beforeDuplicate = structuredClone(state.row);
		const duplicate = await service.handle(web({ request: start, config }));
		expect(duplicate.status).toBe(200);
		expect((await duplicate.json()).result.state).toBe("unavailable");
		expect(state.row).toEqual(beforeDuplicate);
		expect(privateWrites).toBe(1);
		expect(
			operations().filter((operation) => operation === "start"),
		).toHaveLength(1);
		expect(state.row.journal.initialLifecycle.start.state).toBe("started");
	});
}
