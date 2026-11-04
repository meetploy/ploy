import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import {
	Agent,
	request as httpsRequest,
	createServer as httpsServer,
} from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";

import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";

import {
	INITIAL_HOST_PG_NATIVE_DSN,
	initialHostPgPins,
	verifyInitialHostPgIdentity,
} from "./testing/execution-initial-host-target.fixture.js";

const expectedSourceCommit =
	process.env.PLOY_INITIAL_HTTP_SOURCE_COMMIT ??
	"701ef9b855bd91ea76be438fba116bc2edd83fa1";

const rootCauseOnly = process.env.PLOY_INITIAL_HTTP_ROOTCAUSE_ONLY === "1";
let sourceClientPrototype: any;

const enabled = process.env.PLOY_INITIAL_HTTP_PG === "1";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const sourceRoot =
	process.env.PLOY_INITIAL_HTTP_SOURCE_ROOT ??
	"/private/tmp/phantom-execution-control";
const nativeFetch = globalThis.fetch;
const oldEnv: Record<string, string | undefined> = {};
let sourceModule: any,
	hostModule: any,
	codec: any,
	protocol: any,
	security: any,
	proofContract: any,
	stateContract: any,
	database: any,
	apiModule: any,
	privateModule: any,
	instrumentation: any,
	logger: any;
let tlsDirectory: string, cert: Buffer, key: Buffer;
let current: any;
function port(server: any) {
	const address = server.address();
	if (!address || typeof address === "string") {
		throw Error("Owned listener missing");
	}
	return address.port as number;
}
async function listen(server: any) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return port(server);
}
async function stopListener(server: any) {
	if (!server?.listening) {
		return;
	}
	server.closeAllConnections();
	await new Promise<void>((resolve, reject) =>
		server.close((error?: Error) => (error ? reject(error) : resolve())),
	);
}
async function setupHttp() {
	expect(expectedSourceCommit).toMatch(/^[a-f0-9]{40}$/);
	expect(
		execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: sourceRoot,
			encoding: "utf8",
		}).trim(),
	).toBe(expectedSourceCommit);
	expect(
		execFileSync("git", ["status", "--porcelain"], {
			cwd: sourceRoot,
			encoding: "utf8",
		}).trim(),
	).toBe("");
	const pins = initialHostPgPins(INITIAL_HOST_PG_NATIVE_DSN);
	for (const name of [
		...Object.keys(pins),
		"SANDBOX_URL",
		"SANDBOX_AUTH_TOKEN",
	]) {
		oldEnv[name] = process.env[name];
	}
	Object.assign(process.env, pins);
	for (const [name, value] of Object.entries(pins)) {
		expect(process.env[name], name).toBe(value);
	}
	const { Client } = createRequire(root + "/packages/db/package.json")("pg");
	const client = new Client({
		connectionString: pins.DATABASE_URL,
		connectionTimeoutMillis: 3000,
		query_timeout: 3000,
	});
	try {
		await client.connect();
		await verifyInitialHostPgIdentity((sql) => client.query(sql));
	} finally {
		await client.end();
	}
	sourceModule = await import(
		sourceRoot + "/tests/fixtures/execution-initial-factory.ts"
	);
	sourceClientPrototype = (
		await import(sourceRoot + "/apps/api/src/execution-initial-client.ts")
	).ExecutionInitialLifecycleClient.prototype;
	codec = await import(sourceRoot + "/apps/api/src/authority-codec.ts");
	protocol = await import(
		sourceRoot +
			"/apps/api/src/authority-protocol/execution-initial-lifecycle.ts"
	);
	proofContract = await import(
		sourceRoot + "/apps/api/src/authority-protocol/execution-proof-contract.ts"
	);
	stateContract = await import(
		sourceRoot + "/apps/api/src/authority-protocol/execution-initial-state.ts"
	);
	security = await import(sourceRoot + "/apps/api/src/security.ts");
	hostModule = await import(
		root + "/apps/sandbox/src/testing/execution-initial-host-pg.fixture.ts"
	);
	database = await import("@meetploy/db");
	await verifyInitialHostPgIdentity((sql) => database.pool.query(sql));
	apiModule = await import(
		root + "/apps/api/src/services/execution-initial.ts"
	);
	privateModule = await import(
		root + "/apps/sandbox/src/execution-initial-lifecycle-routes.ts"
	);
	instrumentation = await import("@meetploy/instrumentation");
	logger = (await import("@meetploy/logger")).logger;
	tlsDirectory = mkdtempSync(join(tmpdir(), "ploy-initial-http-"));
	chmodSync(tlsDirectory, 0o700);
	const certPath = join(tlsDirectory, "certificate.pem"),
		keyPath = join(tlsDirectory, "private-key.pem");
	execFileSync(
		"/opt/homebrew/bin/openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=platform.invalid",
			"-addext",
			"subjectAltName=DNS:platform.invalid,DNS:source.invalid,IP:127.0.0.1",
			"-keyout",
			keyPath,
			"-out",
			certPath,
		],
		{ stdio: "ignore" },
	);
	chmodSync(keyPath, 0o600);
	cert = readFileSync(certPath);
	key = readFileSync(keyPath);
}
function nodeHeaders(headers: any) {
	const result = new Headers();
	for (const [name, value] of Object.entries(headers)) {
		if (Array.isArray(value)) {
			for (const entry of value) {
				result.append(name, String(entry));
			}
		} else if (value !== undefined) {
			result.set(name, String(value));
		}
	}
	return result;
}
function pinnedHttps(
	origin: string,
	listenerPort: number,
	observed: any[],
	fault?: string,
) {
	const expected = new URL(origin),
		agent = new Agent({ ca: cert, rejectUnauthorized: true, keepAlive: true });
	const sockets = new WeakSet();
	current.agents.push(agent);
	return async (input: any, init: any) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		expect(url.origin).toBe(expected.origin);
		expect(url.protocol).toBe("https:");
		expect(url.username).toBe("");
		expect(url.password).toBe("");
		expect(typeof init.body).toBe("string");
		const headers = nodeHeaders(init.headers);
		headers.set("Host", expected.host);
		if (fault) {
			headers.set("X-Public-Fixture-Fault", fault);
		}
		return await new Promise<Response>((resolve, reject) => {
			const request = httpsRequest(
				{
					hostname: "127.0.0.1",
					port: listenerPort,
					servername: expected.hostname,
					agent,
					ca: cert,
					rejectUnauthorized: true,
					method: init.method,
					path: url.pathname + url.search,
					headers: Object.fromEntries(headers),
					signal: init.signal,
				},
				(response) => {
					resolve(
						new Response(
							Readable.toWeb(response) as ReadableStream<Uint8Array>,
							{
								status: response.statusCode ?? 502,
								headers: nodeHeaders(response.headers),
							},
						),
					);
				},
			);
			request.once("socket", (socket) => {
				if ("authorized" in socket && !sockets.has(socket)) {
					sockets.add(socket);
					socket.once("secureConnect", () =>
						observed.push({
							origin: expected.origin,
							authorized: (socket as any).authorized,
						}),
					);
				}
			});
			request.once("error", reject);
			request.end(init.body);
		});
	};
}
async function composition(
	options: {
		beforeDelivery?: boolean;
		afterAcceptance?: boolean;
		claim?: boolean;
	} = {},
) {
	if (rootCauseOnly) {
		(globalThis as any)[Symbol.for("initial.http.ROOTCAUSE_ONLY")] = [];
	}
	const state: any = {
		servers: [],
		agents: [],
		wires: [],
		sourceCalls: [],
		privateBodies: [],
		privateRequests: 0,
		publicRequests: 0,
		drops: 0,
		tls: [],
		logs: [],
	};
	current = state;
	state.beforeDelivery = options.beforeDelivery;
	for (const method of ["info", "warn", "error"]) {
		vi.spyOn(logger, method).mockImplementation((...args: any[]) => {
			state.logs.push(inspect(args, { depth: 8 }));
		});
	}
	const transport = { current: undefined as any };
	state.source = await sourceModule.initialFactoryFixture(
		async (input: any, init: any) => {
			if (!transport.current) {
				throw Error("HTTP must not launch during Source metadata creation");
			}
			const carrier = JSON.parse(String(init.body)),
				snapshot = await state.source.project.store.read(
					state.source.principal.tenantId,
				),
				record = snapshot.execution[state.source.taskId];
			const wire = {
				request: structuredClone(carrier.request),
				phase: record.phase,
				bodyHash: createHash("sha256").update(String(init.body)).digest("hex"),
			};
			state.wires.push(wire);
			if (carrier.request.action === "start") {
				expect(record.phase).toBe("starting");
				expect(record.initialOperations.start.request).toEqual(carrier.request);
				expect(JSON.stringify(snapshot)).not.toContain(state.config.token);
			}
			const fault =
				carrier.request.action === "start"
					? options.beforeDelivery
						? "before-delivery"
						: options.afterAcceptance
							? "after-acceptance"
							: undefined
					: undefined;
			const send = fault
				? pinnedHttps(
						state.source.authority.project.config.executionPlatformOrigin,
						state.publicPort,
						state.tls,
						fault,
					)
				: transport.current;
			const response = await send(input, init);
			if (
				carrier.request.action === "start" &&
				options.claim &&
				!options.afterAcceptance
			) {
				await claimRuntime(state);
			}
			return response;
		},
		"source-https-" + randomUUID(),
	);
	if (rootCauseOnly) {
		observeSourceTiming(state);
	} else {
		state.timings = [];
	}
	const f = state.source,
		snapshot = await f.project.store.read(f.principal.tenantId),
		task = snapshot.tasks[f.taskId],
		record = snapshot.execution[task.id],
		control = await f.control.read();
	state.task = task;
	state.initial = protocol.executionInitialLifecycleSelectorSchema.parse({
		subject: record.initial.subject,
		registrationReceiptId: record.registrationReceiptId,
		initialDescriptorHash: record.initialLifecycle.initialDescriptorHash,
		startId: record.initialLifecycle.startId,
	});
	const repository = await f.project.publicRepositories.resolveStoredPublic(
		task.repositoryBinding,
	);
	state.config = protocol.executionInitialLifecycleConfigSchema.parse({
		apiUrl: f.config.apiUrl,
		token: security.runnerToken(
			{
				tenantId: task.tenantId,
				taskId: task.id,
				attemptId: task.attemptId,
				epoch: 1,
				exp: Math.min(task.retentionUntil, task.executionExpiresAt),
			},
			sourceModule.INITIAL_FACTORY_RUNNER_SECRET,
		),
		taskId: task.id,
		agent: task.agent,
		cwd: "/workspace/repo",
		journalDir: "/var/lib/phantom/journal",
		uid: 10001,
		gid: 10001,
		env: {},
		inference: true,
		initialExecution: {
			taskId: task.id,
			attemptId: task.attemptId,
			epoch: 1,
			bootId: state.initial.subject.bootId,
			conversationId: task.conversationId,
			executionExpiresAt: task.executionExpiresAt,
			initialAgentHash: record.initialLifecycle.initialAgentHash,
			publicSource: {
				repositoryId: repository.id,
				url: repository.url,
				revision: task.source.revision,
			},
		},
	});
	const allowed = new Set([
		proofContract.EXECUTION_PROOF_PATH,
		proofContract.EXECUTION_READY_PUBLICATION_PATH,
		stateContract.EXECUTION_INITIAL_STATE_PATH,
	]);
	const sourceServer = httpsServer(
		{ key, cert },
		getRequestListener(async (request) => {
			const url = new URL(request.url);
			if (
				request.method !== "POST" ||
				url.search ||
				!allowed.has(url.pathname)
			) {
				return new Response(null, { status: 404 });
			}
			state.sourceCalls.push(url.pathname);
			const started = performance.now();
			try {
				return await f.deployment.fetch(request);
			} finally {
				state.timings.push({
					name: "Source HTTPS handler",
					path: url.pathname,
					elapsed: performance.now() - started,
					finished: Date.now(),
				});
			}
		}),
	);
	state.servers.push(sourceServer);
	const sourcePort = await listen(sourceServer);
	const sourceTransport = pinnedHttps(f.config.apiUrl, sourcePort, state.tls);
	state.host = await hostModule.initialHostPgFixture({
		descriptor: record.initial.descriptor,
		initial: state.initial,
		trust: control.trust,
		backendPrivate: f.keys.secrets.backend.privateKey,
		platformPrivate: f.keys.secrets.request.privateKey,
		evidencePrivate: f.keys.secrets.evidence.privateKey,
		authorization: {
			configurationPolicyRevision: control.revision,
			policyPublicationHash: control.head,
			resources: record.resources.facts,
		},
		initialAgentHash: record.initialLifecycle.initialAgentHash,
		configBytes: codec.executionSignedBytes(state.config).toString("utf8"),
		sourceTransport,
	});
	const privateApp = new Hono().route(
		"/v1/sandboxes/_private_execution",
		privateModule.createPrivateExecutionInitialRoutes(),
	);
	const privateServer = httpServer(
		getRequestListener(async (request) => {
			state.privateRequests++;
			if (
				request.headers.get("Authorization") ===
				"Bearer PUBLIC-HTTP-internal-token"
			) {
				const probe = request
					.clone()
					.arrayBuffer()
					.then((bytes) => {
						state.privateBodies.push({
							hash: createHash("sha256")
								.update(new Uint8Array(bytes))
								.digest("hex"),
							url: request.url,
							headers: Object.fromEntries(request.headers),
						});
					});
				state.bodyProbes ??= [];
				state.bodyProbes.push(probe);
			}
			return await privateApp.fetch(request);
		}),
	);
	state.servers.push(privateServer);
	const privatePort = await listen(privateServer);
	state.privateOrigin = `http://127.0.0.1:${privatePort}`;
	process.env.SANDBOX_URL = state.privateOrigin;
	process.env.SANDBOX_AUTH_TOKEN = "PUBLIC-HTTP-internal-token";
	const fixtureFetch = globalThis.fetch;
	globalThis.fetch = async (input: any, init?: any) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.origin === state.privateOrigin) {
			return await nativeFetch(input, init);
		}
		return await fixtureFetch(input, init);
	};
	const publicApp = new Hono();
	publicApp.use(
		"*",
		instrumentation.createTracingMiddleware({
			serviceName: "initial-http-test",
		}),
	);
	publicApp.use("*", instrumentation.createRequestObservabilityMiddleware());
	publicApp.use(
		"*",
		instrumentation.createHonoRequestLogger({ service: "initial-http-test" }),
	);
	publicApp.route(
		"/execution-backends",
		apiModule.createExecutionInitialGateway(),
	);
	const publicServer = httpsServer({ key, cert }, (incoming, outgoing) => {
		state.publicRequests++;
		if (incoming.headers["x-public-fixture-fault"] === "before-delivery") {
			state.drops++;
			incoming.socket.destroy();
			return;
		}
		void getRequestListener(async (request) => {
			const response = await publicApp.fetch(request);
			if (
				request.headers.get("X-Public-Fixture-Fault") === "after-acceptance"
			) {
				const body = await response.clone().json();
				expect(body.result.state).toBe("supervisor-running");
				await claimRuntime(state);
				state.drops++;
				void response.body?.cancel();
				outgoing.destroy();
				return new Response(null, { status: 503 });
			}
			return response;
		})(incoming, outgoing);
	});
	state.servers.push(publicServer);
	state.publicPort = await listen(publicServer);
	transport.current = pinnedHttps(
		f.authority.project.config.executionPlatformOrigin,
		state.publicPort,
		state.tls,
	);
	state.publicTransport = transport.current;
	return state;
}
async function claimRuntime(state: any) {
	const identity = security.verifyRunner(
		state.config.token,
		sourceModule.INITIAL_FACTORY_RUNNER_SECRET,
	);
	await state.source.service.claim(identity, state.initial.subject.bootId);
}
async function provision(state: any) {
	const f = state.source;
	try {
		const result = await f.service.initialLifecycle.provision(
			f.principal.tenantId,
			f.taskId,
		);
		expect(result.result.state).toBe("controller-ready");
		return result;
	} catch (error) {
		if (!rootCauseOnly) {
			throw error;
		}
		const diagnostic = {
			timings: state.timings,
			wireActions: state.wires.map((entry: any) => entry.request.action),
			publicRequests: state.publicRequests,
			privateRequests: state.privateRequests,
			providerCalls: state.host.calls.length,
			tls: state.tls,
			hostGuardTrace: (globalThis as any)[
				Symbol.for("initial.http.ROOTCAUSE_ONLY")
			]?.slice(-80),
		};
		throw new Error(
			"Actual immutable Source preparation/HTTP diagnostic: " +
				JSON.stringify(diagnostic),
			{ cause: error },
		);
	}
}
async function verifyTransport(state: any) {
	await Promise.all(state.bodyProbes ?? []);
	expect(state.host.transportErrors).toEqual([]);
	expect(state.source.counters().generic).toBe(0);
	expect(state.source.counters().grants).toBe(0);
	expect(state.tls.length).toBeGreaterThanOrEqual(2);
	expect(state.tls.every((entry: any) => entry.authorized)).toBe(true);
	for (const wire of state.wires.filter(
		(entry: any) => entry.request.action !== "start" || !state.beforeDelivery,
	)) {
		expect(
			state.privateBodies.some((entry: any) => entry.hash === wire.bodyHash),
		).toBe(true);
	}
	for (const entry of state.privateBodies) {
		expect(new URL(entry.url).pathname).toBe(
			"/v1/sandboxes/_private_execution/initial",
		);
		expect(entry.headers.authorization).toBe(
			"Bearer PUBLIC-HTTP-internal-token",
		);
		expect(entry.headers.cookie).toBeUndefined();
		expect(entry.headers["x-public-fixture-fault"]).toBeUndefined();
	}
	const log = state.logs.join("\n");
	expect(log).not.toContain(state.config.token);
	expect(log).not.toContain("PUBLIC-HTTP-internal-token");
	expect(log).not.toContain(
		codec.executionSignedBytes(state.config).toString("utf8"),
	);
}
async function cleanupHttp() {
	if (!current) {
		return;
	}
	for (const server of current.servers ?? []) {
		await stopListener(server);
	}
	for (const agent of current.agents ?? []) {
		agent.destroy();
	}
	await current.host?.cleanup();
	current.source?.close();
	vi.restoreAllMocks();
	globalThis.fetch = nativeFetch;
	current = undefined;
}
async function finishHttp() {
	if (database) {
		await database.pool.end();
	}
	for (const [name, value] of Object.entries(oldEnv)) {
		if (value === undefined) {
			Reflect.deleteProperty(process.env, name);
		} else {
			process.env[name] = value;
		}
	}
	if (tlsDirectory) {
		rmSync(tlsDirectory, { recursive: true, force: true });
	}
}
async function normalHttps() {
	const state = await composition(),
		f = state.source;
	expect(f.authority.runtimeAvailable).toBe(false);
	expect(
		(await f.service.initialLifecycle.qualify()).applicationRuntimeSha256,
	).toBeNull();
	await provision(state);
	const result = await f.service.initialLifecycle.start(
		f.principal.tenantId,
		f.taskId,
	);
	expect(result.result.state).toBe("supervisor-running");
	const started = state.wires.find(
			(entry: any) => entry.request.action === "start",
		),
		stored = await f.project.store.read(f.principal.tenantId),
		row = await state.host.independent();
	expect(row.journal.initialLifecycle.start.request).toEqual(started.request);
	expect(stored.execution[f.taskId].initialOperations.start.request).toEqual(
		started.request,
	);
	expect(stored.execution[f.taskId].initialOperations.start.outcome).toBe(
		"acknowledged",
	);
	expect(JSON.stringify(stored)).not.toContain(state.config.token);
	expect(
		(await f.service.initialLifecycle.inspect(f.principal.tenantId, f.taskId))
			.result.state,
	).toBe("supervisor-running");
	expect(
		(await f.service.initialLifecycle.stop(f.principal.tenantId, f.taskId))
			.result.state,
	).toBe("teardown-confirmed");
	expect(
		state.wires.filter((entry: any) => entry.request.action === "start"),
	).toHaveLength(1);
	expect(state.sourceCalls).toContain(proofContract.EXECUTION_PROOF_PATH);
	expect(state.sourceCalls).toContain(
		stateContract.EXECUTION_INITIAL_STATE_PATH,
	);
	await verifyTransport(state);
}
async function lostBeforeHttps(readFirst: boolean) {
	const state = await composition({ beforeDelivery: true }),
		f = state.source;
	await provision(state);
	const beforeStartCalls = state.host.calls.length;
	await expect(
		f.service.initialLifecycle.start(f.principal.tenantId, f.taskId),
	).rejects.toThrow();
	const before = await f.project.store.read(f.principal.tenantId),
		original = before.execution[f.taskId].initialOperations.start;
	expect(original.outcome).toBe("uncertain");
	expect(
		(await state.host.independent()).journal.initialLifecycle.start,
	).toBeUndefined();
	if (readFirst) {
		expect(
			(await f.service.initialLifecycle.inspect(f.principal.tenantId, f.taskId))
				.result.state,
		).toBe("not-started");
	}
	expect(
		(await f.service.initialLifecycle.stop(f.principal.tenantId, f.taskId))
			.result.state,
	).toBe("teardown-confirmed");
	const after = await f.project.store.read(f.principal.tenantId);
	expect(after.execution[f.taskId].phase).toBe("closed");
	expect(after.execution[f.taskId].initialOperations.start.request).toEqual(
		original.request,
	);
	expect(after.tasks[f.taskId].bootId).toBeUndefined();
	expect(
		(await state.host.independent()).journal.initialLifecycle.start,
	).toBeUndefined();
	expect(state.drops).toBe(1);
	expect(
		state.host.calls
			.slice(beforeStartCalls)
			.filter(
				(call: any) => call.method === "PUT" && call.path.endsWith("/files"),
			),
	).toHaveLength(0);
	await verifyTransport(state);
}
async function lostAfterHttps() {
	const state = await composition({ afterAcceptance: true }),
		f = state.source;
	await provision(state);
	await expect(
		f.service.initialLifecycle.start(f.principal.tenantId, f.taskId),
	).rejects.toThrow();
	const before = await f.project.store.read(f.principal.tenantId),
		original = before.execution[f.taskId].initialOperations.start;
	expect(original.outcome).toBe("uncertain");
	expect(
		(await state.host.independent()).journal.initialLifecycle.start.request,
	).toEqual(original.request);
	expect(before.execution[f.taskId].phase).toBe("launched");
	const report = await f.deployment.reconcile();
	expect(report.filter((entry: any) => entry.error)).toEqual([]);
	const after = await f.project.store.read(f.principal.tenantId);
	expect(after.execution[f.taskId].initialOperations.start.outcome).toBe(
		"acknowledged",
	);
	expect(after.execution[f.taskId].initialOperations.start.request).toEqual(
		original.request,
	);
	expect(
		state.wires.filter((entry: any) => entry.request.action === "start"),
	).toHaveLength(1);
	expect(state.drops).toBe(1);
	await verifyTransport(state);
}
async function revokedHttps() {
	const state = await composition({ claim: true }),
		f = state.source;
	await provision(state);
	expect(
		(await f.service.initialLifecycle.start(f.principal.tenantId, f.taskId))
			.result.state,
	).toBe("supervisor-running");
	const { signOperatorPublication } = await import(
			sourceRoot + "/apps/api/src/authority-control.ts"
		),
		control = await f.control.read();
	await f.control.publish(
		signOperatorPublication(
			{
				version: 2,
				authorityClass: "phantom-operator-policy",
				action: "publish-policy",
				publisher: f.keys.publisher,
				releaseSeq: Number(control.releaseSeq) + 1,
				expectedHead: control.head,
				publicationId: "HTTP-DENY-EXECUTION-KEEP-CUSTODY",
				policy: {
					...control.policy,
					agents: control.policy.agents.map((agent: any) => ({
						...agent,
						available: false,
					})),
					runtimePin: { ...control.policy.runtimePin, sha256: "e".repeat(64) },
				},
				trust: control.trust,
			},
			f.keys.secrets.operator.privateKey,
		),
	);
	await f.project.budget.finishTurn(state.task.projectSandboxReservationId, {
		tenantId: state.task.tenantId,
		taskId: state.task.id,
		terminal: true,
	});
	const sourceReads = state.sourceCalls.length;
	expect(
		(await f.service.initialLifecycle.inspect(f.principal.tenantId, f.taskId))
			.result.state,
	).toBe("supervisor-running");
	expect(
		(await f.service.initialLifecycle.stop(f.principal.tenantId, f.taskId))
			.result.state,
	).toBe("teardown-confirmed");
	expect(state.sourceCalls).toHaveLength(sourceReads);
	expect((await state.host.independent()).status).toBe("erased");
	await verifyTransport(state);
}
async function unauthorizedHttp() {
	const state = await composition();
	const body = "PRIVATE-never-dispatch";
	for (const authorization of [
		undefined,
		"Bearer wrong",
		"Bearer PUBLIC.signed.worker",
	]) {
		const response = await nativeFetch(
			new URL("/v1/sandboxes/_private_execution/initial", state.privateOrigin)
				.href,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					...(authorization ? { Authorization: authorization } : {}),
				},
				body,
			},
		);
		expect(response.status).toBe(401);
		expect(await response.text()).not.toContain(body);
	}
	expect(
		(await state.host.independent()).journal.initialLifecycle,
	).toBeUndefined();
	expect(state.host.calls).toHaveLength(0);
	expect(state.sourceCalls).toHaveLength(0);
	expect(state.logs.join("\n")).not.toContain(body);
}
function httpTests() {
	// Fixture module loading/TLS generation only; no protocol request window is changed.
	beforeAll(setupHttp, 120000);
	afterEach(cleanupHttp);
	afterAll(finishHttp);
	it(
		"real HTTPS Source -> public relay -> private HTTP -> closed Host/store plus real Source proof HTTPS",
		normalHttps,
	);
	it("real HTTPS START socket loss before delivery retains original READ/STOP custody", () =>
		lostBeforeHttps(true));
	it("real HTTPS START socket loss before delivery permits direct STOP without READ", () =>
		lostBeforeHttps(false));
	it(
		"real HTTPS lost START ACK reconciles READ-only without resending config",
		lostAfterHttps,
	);
	it(
		"real HTTPS original READ/STOP survive execution/runtime/funding revocation",
		revokedHttps,
	);
	it(
		"real private HTTP rejects missing/wrong/worker bearer without ledger/provider effects",
		unauthorizedHttp,
	);
}
describe.skipIf(!enabled)(
	"owned HTTPS INITIAL connection / Source701ef9 + native PG / provider synthetic only",
	httpTests,
);
function observeSourceTiming(state: any) {
	state.timings = [];
	const f = state.source;
	for (const [object, name] of [
		[f.service.initialLifecycle, "effect"],
		[f.service.initialLifecycle, "persist"],
		[f.authority, "currentControl"],
		[f.project.budget, "readReservation"],
		[f.project.store, "mutateCas"],
	] as const) {
		const original = object[name].bind(object);
		vi.spyOn(object, name).mockImplementation(async (...args: any[]) => {
			const before = Date.now(),
				started = performance.now();
			const fence =
				name === "persist"
					? args[0]?.notAfter
					: name === "mutateCas"
						? args[2]?.notAfter
						: undefined;
			const entry: any = {
				name,
				before,
				fence,
				remaining: fence === undefined ? undefined : fence - before,
			};
			state.timings.push(entry);
			try {
				const result = await original(...args);
				if (name === "effect") {
					entry.notAfter = result.notAfter;
				}
				return result;
			} catch (error) {
				entry.error = (error as any)?.code ?? "error";
				throw error;
			} finally {
				entry.elapsed = performance.now() - started;
				entry.finished = Date.now();
			}
		});
	}
	const issue = sourceClientPrototype.issue;
	vi.spyOn(sourceClientPrototype, "issue").mockImplementation(async function (
		this: any,
		...args: any[]
	) {
		const started = performance.now(),
			entry: any = {
				name: "client.issue",
				action: args[0]?.action,
				before: Date.now(),
			};
		state.timings.push(entry);
		try {
			return await Reflect.apply(issue, this, args);
		} catch (error) {
			entry.error = (error as any)?.code ?? "error";
			throw error;
		} finally {
			entry.elapsed = performance.now() - started;
			entry.finished = Date.now();
		}
	});
}
