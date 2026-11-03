import { createHash } from "node:crypto";

import { expect, test } from "vitest";

import {
	executionCanonicalHash,
	executionSignedBytes,
} from "./execution-authority.js";
import {
	executionInitialLifecycleConfigSchema,
	executionInitialLifecycleRequestHash,
	parseExecutionInitialLifecycleCarrier,
	signExecutionInitialLifecycleRequest,
	signExecutionInitialLifecycleResponse,
	verifyExecutionInitialLifecycleRequest,
	verifyExecutionInitialLifecycleResponse,
} from "./execution-initial-lifecycle.js";
import { initialLifecycleFixture } from "./testing/execution-initial-lifecycle.fixture.js";

function withoutSignature<T extends { signature: string }>(value: T) {
	const { signature: _signature, ...body } = value;
	return body;
}
function lifecycleTests() {
	test.each(["describe", "provision", "start", "read", "stop"] as const)(
		"authenticates exact %s request/reply with distinct current enrolled roles",
		(action) => {
			const f = initialLifecycleFixture(),
				request = f.request(action),
				response = f.reply(request);
			expect(
				verifyExecutionInitialLifecycleRequest(request, f.expected()),
			).toEqual(request);
			expect(
				verifyExecutionInitialLifecycleResponse(
					response,
					request,
					f.expected(),
				),
			).toEqual(response);
			expect(response).not.toHaveProperty("owner");
			expect(response).not.toHaveProperty("permission");
		},
	);
	test("full signed manifest hash includes signature but private config stays outside it", () => {
		const f = initialLifecycleFixture();
		expect(executionInitialLifecycleRequestHash(f.start)).toBe(
			executionCanonicalHash("execution-initial-lifecycle-request", f.start),
		);
		expect(executionInitialLifecycleRequestHash(f.start)).not.toBe(
			executionCanonicalHash(
				"execution-initial-lifecycle-request",
				withoutSignature(f.start),
			),
		);
		expect(JSON.stringify(f.start)).not.toContain(f.config.token);
		expect(
			parseExecutionInitialLifecycleCarrier(
				{ request: f.start, config: f.configBytes },
				f.configExpected,
			),
		).toEqual({ request: f.start, config: f.configBytes });
		expect(() =>
			parseExecutionInitialLifecycleCarrier({
				request: f.start,
				config: f.configBytes,
			}),
		).toThrow("EXECUTION_INITIAL_LIFECYCLE_INVALID");
	});
	test.each(["describe", "provision", "read", "stop"] as const)(
		"%s forbids any private config carrier",
		(action) => {
			const f = initialLifecycleFixture();
			expect(
				parseExecutionInitialLifecycleCarrier({ request: f.request(action) }),
			).toEqual({ request: f.request(action) });
			expect(() =>
				parseExecutionInitialLifecycleCarrier(
					{ request: f.request(action), config: f.configBytes },
					f.configExpected,
				),
			).toThrow();
		},
	);
	test("requires full v2 descriptor and recomputes both immutable FIRST domains", () => {
		const f = initialLifecycleFixture(),
			request = f.request("provision");
		const body = withoutSignature(request);
		expect(() =>
			signExecutionInitialLifecycleRequest(
				{ ...body, descriptor: undefined },
				f.backendPrivate,
			),
		).toThrow();
		const descriptor = structuredClone(f.derived.descriptor);
		descriptor.actor.reservedBootId = "PUBLIC-other";
		expect(() =>
			signExecutionInitialLifecycleRequest(
				{ ...body, descriptor },
				f.backendPrivate,
			),
		).toThrow();
		expect(f.initial.initialDescriptorHash).toBe(
			executionCanonicalHash(
				"execution-initial-descriptor",
				f.derived.descriptor,
			),
		);
		expect(f.initial.startId).toBe(
			executionCanonicalHash("execution-initial-lifecycle", {
				initialDescriptorHash: f.initial.initialDescriptorHash,
			}),
		);
	});
	test.each(["initialAgentHash", "authorization", "initial"] as const)(
		"START cannot replace own independently expected %s",
		(field) => {
			const f = initialLifecycleFixture(),
				expected = f.expected();
			if (field === "initialAgentHash") {
				expected.initialAgentHash = "0".repeat(64);
			}
			if (field === "authorization") {
				expected.authorization = {
					...f.authorization,
					configurationPolicyRevision: 8,
				};
			}
			if (field === "initial") {
				expected.initial = {
					...f.initial,
					registrationReceiptId: "0".repeat(64),
				};
			}
			expect(() =>
				verifyExecutionInitialLifecycleRequest(f.start, expected),
			).toThrow();
		},
	);
	test.each(["describe", "provision", "start", "read", "stop"] as const)(
		"%s authority windows are original and half-open",
		(action) => {
			const f = initialLifecycleFixture(),
				request = f.request(action);
			for (const now of [request.issuedAt - 1, request.expiresAt]) {
				expect(() =>
					verifyExecutionInitialLifecycleRequest(request, {
						...f.expected(),
						now,
					}),
				).toThrow();
			}
			expect(
				verifyExecutionInitialLifecycleRequest(request, {
					...f.expected(),
					now: request.issuedAt,
				}),
			).toEqual(request);
			const max =
				action === "provision"
					? 120000
					: ["describe", "read"].includes(action)
						? 3000
						: 30000;
			expect(() =>
				signExecutionInitialLifecycleRequest(
					{
						...withoutSignature(request),
						expiresAt: request.issuedAt + max + 1,
					},
					f.backendPrivate,
				),
			).toThrow();
		},
	);
	test.each(["read", "stop"] as const)(
		"%s remains authenticated after original allocation expiry without resource/funding eligibility",
		(action) => {
			const f = initialLifecycleFixture();
			const issuedAt = f.initial.subject.executionExpiresAt + 1;
			const request = signExecutionInitialLifecycleRequest(
				{
					...withoutSignature(f.request(action)),
					issuedAt,
					expiresAt: issuedAt + 1000,
				},
				f.backendPrivate,
			);
			const expected = { ...f.expected(), now: issuedAt };
			delete expected.authorization;
			delete expected.initialAgentHash;
			expect(verifyExecutionInitialLifecycleRequest(request, expected)).toEqual(
				request,
			);
		},
	);
	test.each(["backend-response", "platform-request"] as const)(
		"rejects revoked or ambiguous current %s key",
		(role) => {
			const f = initialLifecycleFixture(),
				expected = f.expected();
			expected.trust = structuredClone(f.trust);
			expected.trust.keys.find((key) => key.role === role)!.status = "revoked";
			expect(() =>
				verifyExecutionInitialLifecycleResponse(
					f.reply(f.start),
					f.start,
					expected,
				),
			).toThrow();
			expected.trust = structuredClone(f.trust);
			expected.trust.keys.push(
				structuredClone(expected.trust.keys.find((key) => key.role === role)!),
			);
			expect(() =>
				verifyExecutionInitialLifecycleResponse(
					f.reply(f.start),
					f.start,
					expected,
				),
			).toThrow();
		},
	);
	test("rejects cross-role aliases, recovery class and scope substitutions", () => {
		const f = initialLifecycleFixture(),
			expected = f.expected();
		expected.trust = structuredClone(f.trust);
		expected.trust.keys.find(
			(key) => key.role === "platform-request",
		)!.publicKey = expected.trust.keys.find(
			(key) => key.role === "backend-response",
		)!.publicKey;
		expect(() =>
			verifyExecutionInitialLifecycleRequest(f.start, expected),
		).toThrow();
		for (const patch of [
			{ purpose: "execution-recovery" },
			{ authorityClass: "backend-execution-request" },
			{ project: { ...f.header.project, projectId: "PUBLIC-other" } },
		]) {
			expect(() =>
				verifyExecutionInitialLifecycleRequest(
					{ ...f.start, ...patch },
					f.expected(),
				),
			).toThrow();
		}
	});
	test.each(["read", "stop"] as const)(
		"null %s is strict pre-START and never a wildcard for an existing slot",
		(action) => {
			const f = initialLifecycleFixture(),
				request = f.request(action, true),
				response = f.reply(request);
			expect(
				verifyExecutionInitialLifecycleResponse(
					response,
					request,
					f.expected(true),
				),
			).toEqual(response);
			expect(() =>
				verifyExecutionInitialLifecycleRequest(request, f.expected()),
			).toThrow();
			expect(() =>
				verifyExecutionInitialLifecycleRequest(
					f.request(action),
					f.expected(true),
				),
			).toThrow();
			const omitted = f.expected(true);
			delete omitted.originalStartCommitment;
			expect(() =>
				verifyExecutionInitialLifecycleRequest(request, omitted),
			).toThrow();
		},
	);
	test("READ binds fresh request hash/nonce separately from original signed START commitment", () => {
		const f = initialLifecycleFixture(),
			request = f.request("read"),
			response = f.reply(request);
		for (const patch of [
			{ requestHash: f.commitment.requestHash },
			{ nonce: Buffer.alloc(32, 2).toString("base64url") },
			{
				originalStartCommitment: {
					...f.commitment,
					requestHash: executionInitialLifecycleRequestHash(request),
				},
			},
		]) {
			const wrong = signExecutionInitialLifecycleResponse(
				{ ...withoutSignature(response), ...patch },
				f.platformPrivate,
			);
			expect(() =>
				verifyExecutionInitialLifecycleResponse(wrong, request, f.expected()),
			).toThrow();
		}
	});
	test("provision receipt is null-only and describe cannot claim Root/product outcomes", () => {
		const f = initialLifecycleFixture(),
			provision = f.reply(f.request("provision")),
			describe = f.reply(f.request("describe"));
		expect(() =>
			signExecutionInitialLifecycleResponse(
				{
					...withoutSignature(provision),
					originalStartCommitment: f.commitment,
				},
				f.platformPrivate,
			),
		).toThrow();
		expect(() =>
			signExecutionInitialLifecycleResponse(
				{
					...withoutSignature(describe),
					result: {
						state: "supervisor-running",
						stagingCleanup: "confirmed",
						processObservedAt: f.at + 5,
					},
				},
				f.platformPrivate,
			),
		).toThrow();
		if (describe.result.state !== "software-description") {
			throw Error("fixture");
		}
		expect(() =>
			signExecutionInitialLifecycleResponse(
				{
					...withoutSignature(describe),
					result: { ...describe.result, availability: { public: false } },
				},
				f.platformPrivate,
			),
		).toThrow();
	});
	test("controller-ready evidence is current-role authenticated, actor-bound metadata, not an owner", () => {
		const f = initialLifecycleFixture(),
			request = f.request("provision"),
			response = f.reply(request),
			expected = f.expected();
		expected.trust = structuredClone(f.trust);
		expected.trust.keys.find(
			(key) => key.role === "controller-evidence",
		)!.status = "revoked";
		expect(() =>
			verifyExecutionInitialLifecycleResponse(response, request, expected),
		).toThrow();
	});
	test.each([
		"model",
		"env",
		"apiUrl",
		"publicSource",
		"agentHash",
		"tuple",
		"recovery",
	])(
		"canonical private config rejects altered %s even with newly signed digest",
		(field) => {
			const f = initialLifecycleFixture(),
				config: Record<string, unknown> = structuredClone(f.config);
			if (field === "model") {
				config.agent = { ...f.config.agent, model: "" };
			}
			if (field === "env") {
				config.env = { OPENAI_API_KEY: "PUBLIC-SYNTHETIC-NOT-ALLOWED" };
			}
			if (field === "apiUrl") {
				config.apiUrl = "https://other-source.invalid";
			}
			if (field === "publicSource") {
				config.initialExecution = {
					...f.config.initialExecution,
					publicSource: {
						...f.config.initialExecution.publicSource,
						url: "https://github.com/example/other.git",
					},
				};
			}
			if (field === "agentHash") {
				config.agent = { ...f.config.agent, model: "PUBLIC-DIFFERENT-MODEL" };
			}
			if (field === "tuple") {
				config.initialExecution = {
					...f.config.initialExecution,
					bootId: "PUBLIC-other-boot",
				};
			}
			if (field === "recovery") {
				config.recovery = {};
			}
			const bytes = executionSignedBytes(config).toString("utf8");
			const request = signExecutionInitialLifecycleRequest(
				{
					...withoutSignature(f.start),
					configByteLength: Buffer.byteLength(bytes),
					configSha256: createHash("sha256").update(bytes).digest("hex"),
				},
				f.backendPrivate,
			);
			expect(() =>
				parseExecutionInitialLifecycleCarrier(
					{ request, config: bytes },
					f.configExpected,
				),
			).toThrow("EXECUTION_INITIAL_LIFECYCLE_INVALID");
		},
	);
	test("accepts exact64KiB config but not whitespace, unknown fields, oversize or noncanonical JSON", () => {
		const f = initialLifecycleFixture(),
			config = structuredClone(f.config);
		config.token += "x".repeat(65536 - Buffer.byteLength(f.configBytes));
		const bytes = executionSignedBytes(config).toString("utf8");
		expect(Buffer.byteLength(bytes)).toBe(65536);
		const request = signExecutionInitialLifecycleRequest(
			{
				...withoutSignature(f.start),
				configByteLength: 65536,
				configSha256: createHash("sha256").update(bytes).digest("hex"),
			},
			f.backendPrivate,
		);
		expect(
			parseExecutionInitialLifecycleCarrier(
				{ request, config: bytes },
				f.configExpected,
			).request,
		).toEqual(request);
		for (const candidate of [
			" " + f.configBytes,
			f.configBytes + " ",
			bytes + "x",
		]) {
			expect(() =>
				parseExecutionInitialLifecycleCarrier(
					{ request: f.start, config: candidate },
					f.configExpected,
				),
			).toThrow();
		}
		expect(() =>
			parseExecutionInitialLifecycleCarrier(
				{ request: f.start, config: f.configBytes, callback: "forbidden" },
				f.configExpected,
			),
		).toThrow();
	});
	test("plain-data/getter/duplicate guards run before reading packet or expected fields", () => {
		const f = initialLifecycleFixture();
		let reads = 0;
		const expected = f.expected();
		Object.defineProperty(expected, "trust", {
			enumerable: true,
			get() {
				reads++;
				return f.trust;
			},
		});
		expect(() =>
			verifyExecutionInitialLifecycleRequest(f.start, expected),
		).toThrow();
		expect(reads).toBe(0);
		const carrier = { request: f.start, config: f.configBytes };
		Object.defineProperty(carrier, "config", {
			enumerable: true,
			get() {
				reads++;
				return f.configBytes;
			},
		});
		expect(() =>
			parseExecutionInitialLifecycleCarrier(carrier, f.configExpected),
		).toThrow();
		expect(reads).toBe(0);
		const raw = executionSignedBytes(f.start).toString("utf8");
		expect(() =>
			verifyExecutionInitialLifecycleRequest(
				raw.replace("{", '{"version":1,'),
				f.expected(),
			),
		).toThrow();
	});
	test("config schema has no defaults, agent profiles, command/path overrides or paused mode", () => {
		const f = initialLifecycleFixture();
		for (const patch of [
			{ agent: { ...f.config.agent, model: undefined } },
			{ uid: 0 },
			{ cwd: "/root" },
			{ pausedExecution: {} },
			{ command: "forbidden" },
		]) {
			expect(
				executionInitialLifecycleConfigSchema.safeParse({
					...f.config,
					...patch,
				}).success,
			).toBe(false);
		}
	});
	test("pre-start READ can reconcile positively confirmed original teardown without acquiring a START slot", () => {
		const f = initialLifecycleFixture(),
			request = f.request("read", true),
			baseline = f.reply(request);
		const response = signExecutionInitialLifecycleResponse(
			{
				...withoutSignature(baseline),
				result: {
					state: "teardown-confirmed",
					erasure: {
						providerOperationId: "PUBLIC-deletion",
						completedAt: f.at + 5,
						deletionReceiptHash: "1".repeat(64),
					},
				},
			},
			f.platformPrivate,
		);
		expect(
			verifyExecutionInitialLifecycleResponse(
				response,
				request,
				f.expected(true),
			),
		).toEqual(response);
	});
	test("backend and platform signing roles cannot substitute for each other", () => {
		const f = initialLifecycleFixture();
		const wrongRequest = signExecutionInitialLifecycleRequest(
			withoutSignature(f.start),
			f.platformPrivate,
		);
		expect(() =>
			verifyExecutionInitialLifecycleRequest(wrongRequest, f.expected()),
		).toThrow();
		const wrongResponse = signExecutionInitialLifecycleResponse(
			withoutSignature(f.reply(f.start)),
			f.backendPrivate,
		);
		expect(() =>
			verifyExecutionInitialLifecycleResponse(
				wrongResponse,
				f.start,
				f.expected(),
			),
		).toThrow();
	});
	test.each([
		["read", "not-started"],
		["read", "teardown-confirmed"],
		["stop", "teardown-confirmed"],
	] as const)(
		"absent accepted START preserves intended context for %s %s",
		(action, state) => {
			const f = initialLifecycleFixture(),
				request = f.request(action),
				response = f.replyAbsentStart(request, state);
			expect(request).toHaveProperty("originalStartCommitment", f.commitment);
			expect(response).toHaveProperty("originalStartCommitment", null);
			expect(
				verifyExecutionInitialLifecycleResponse(
					response,
					request,
					f.expected(),
				),
			).toEqual(response);
		},
	);
	test.each(["supervisor-running", "unavailable", "unknown"] as const)(
		"absent accepted START cannot borrow caller context for %s",
		(state) => {
			const f = initialLifecycleFixture(),
				request = f.request("read"),
				original = f.replyAbsentStart(request, "teardown-confirmed");
			const result =
				state === "supervisor-running"
					? { state, stagingCleanup: "confirmed", processObservedAt: f.at + 5 }
					: { state, reason: "owner-unavailable" };
			const response = signExecutionInitialLifecycleResponse(
				{ ...withoutSignature(original), result },
				f.platformPrivate,
			);
			expect(() =>
				verifyExecutionInitialLifecycleResponse(
					response,
					request,
					f.expected(),
				),
			).toThrow();
		},
	);
}
lifecycleTests();
