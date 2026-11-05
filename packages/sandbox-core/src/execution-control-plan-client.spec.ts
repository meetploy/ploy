import { afterEach, describe, expect, it, vi } from "vitest";

import {
	ExecutionControlPlanClient,
	EXECUTION_CONTROL_PLAN_PATH,
} from "./execution-control-plan-client.js";
import { signExecutionControlPlanReply } from "./execution-control-plan.js";
import { executionControlPlanFixture } from "./testing/execution-control-plan.fixture.js";

import type { ExecutionControlPlanClientOptions } from "./execution-control-plan-client.js";
import type { ExecutionControlPlanRequest } from "./execution-control-plan.js";

function fixture() {
	const f = executionControlPlanFixture();
	let wall = 2200,
		mono = 100;
	const input = {
		subject: f.request.subject,
		contentHash: f.request.contentHash,
		idempotencyKey: f.request.idempotencyKey,
		controlRequestHash: f.request.controlRequestHash,
		expectedPlan: null,
	};
	const window = { wallStart: 2200, monotonicStart: 100, expiresAt: 32000 };
	const requestTrust = vi.fn(async () => structuredClone(f.trust));
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		const request = JSON.parse(
			String(init?.body),
		) as ExecutionControlPlanRequest;
		const reply = signExecutionControlPlanReply(
			{
				...f.replyInput,
				request,
				issuedAt: request.issuedAt,
				expiresAt: request.expiresAt,
			},
			f.backendPrivateKey,
		);
		return new Response(JSON.stringify(reply));
	});
	const platform = f.trust.keys.find((k) => k.role === "platform-request")!;
	const options: ExecutionControlPlanClientOptions = {
		origin: "https://source.invalid",
		signer: {
			issuerId: platform.issuerId,
			keyId: platform.keyId,
			privateKey: f.platformPrivateKey,
		},
		readCurrentTrust: requestTrust,
		clock: () => wall,
		monotonic: () => mono,
		transport,
	};
	return {
		f,
		input,
		window,
		options,
		requestTrust,
		transport,
		wall: (value: number) => {
			wall = value;
		},
		mono: (value: number) => {
			mono = value;
		},
		client: () => new ExecutionControlPlanClient(options),
	};
}
function clientTests() {
	it("checks deadline after each streamed chunk and cancels before decoding an expired body", async () => {
		const f = fixture(),
			original = f.transport.getMockImplementation()!,
			cancel = vi.fn();
		f.transport.mockImplementationOnce(async (...args) => {
			const bytes = new Uint8Array(
				await (await original(...args)).arrayBuffer(),
			);
			let part = 0;
			return new Response(
				new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							if (part++ === 0) {
								controller.enqueue(bytes.subarray(0, 32));
							} else {
								f.wall(2450);
								controller.enqueue(bytes.subarray(32));
								controller.close();
							}
						},
						cancel,
					},
					{ highWaterMark: 0 },
				),
			);
		});
		await expect(f.client().read(f.input, f.window)).rejects.toThrow(
			"EXECUTION_CONTROL_PLAN_UNAVAILABLE",
		);
		expect(f.requestTrust).toHaveBeenCalledTimes(1);
	});
	it("cancels an uncooperative streamed body at the original deadline", async () => {
		vi.useFakeTimers();
		const f = fixture(),
			cancel = vi.fn();
		f.transport.mockImplementationOnce(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>(
						{ pull: () => new Promise<void>(() => {}), cancel },
						{ highWaterMark: 0 },
					),
				),
		);
		const operation = expect(
			f.client().read(f.input, f.window),
		).rejects.toThrow("EXECUTION_CONTROL_PLAN_UNAVAILABLE");
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(250);
		await operation;
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(f.requestTrust).toHaveBeenCalledTimes(1);
	});
	it.each([
		{ wallStart: 1950, monotonicStart: 100, expiresAt: 32000 },
		{ wallStart: 2200, monotonicStart: 101, expiresAt: 32000 },
		{ wallStart: 2201, monotonicStart: 100, expiresAt: 32000 },
		{ wallStart: 2200, monotonicStart: 100, expiresAt: 2200 },
	])(
		"rejects an already invalid INTERNAL entry window $wallStart/$monotonicStart/$expiresAt",
		async (window) => {
			const f = fixture();
			await expect(f.client().read(f.input, window)).rejects.toThrow(
				"EXECUTION_CONTROL_PLAN_UNAVAILABLE",
			);
			expect(f.requestTrust).not.toHaveBeenCalled();
			expect(f.transport).not.toHaveBeenCalled();
		},
	);
	afterEach(() => vi.useRealTimers());
	it("uses only the fixed enrolled Source path and returns verified metadata after fresh trust", async () => {
		const f = fixture(),
			reply = await f.client().read(f.input, f.window);
		expect(reply.planHash).toBe(f.f.reply.planHash);
		expect(f.requestTrust).toHaveBeenCalledTimes(2);
		expect(f.transport).toHaveBeenCalledTimes(1);
		const [url, init] = f.transport.mock.calls[0];
		expect(String(url)).toBe(
			`https://source.invalid${EXECUTION_CONTROL_PLAN_PATH}`,
		);
		expect(init?.method).toBe("POST");
		expect(init?.redirect).toBe("error");
		expect(init?.headers).toEqual({ "content-type": "application/json" });
	});
	it("checks exact stable plan reference and supplied Root nonce at a per-use READ", async () => {
		const f = fixture(),
			expectedPlan = {
				operationId: f.f.reply.operationId,
				planRevision: f.f.reply.planRevision,
				planHash: f.f.reply.planHash,
			},
			nonce = Buffer.alloc(32, 5).toString("base64url");
		const reply = await f
			.client()
			.read({ ...f.input, expectedPlan, nonce }, f.window);
		expect(reply.request.mode).toBe("check");
		expect(reply.request.nonce).toBe(nonce);
		expect(reply.request.expectedPlan).toEqual(expectedPlan);
		await expect(
			f.client().read({ ...f.input, expectedPlan }, f.window),
		).rejects.toThrow("EXECUTION_CONTROL_PLAN_UNAVAILABLE");
		expect(f.transport).toHaveBeenCalledTimes(1);
	});
	it("does not renew time already spent queued before this client", async () => {
		const f = fixture();
		const reply = await f
			.client()
			.read(f.input, { ...f.window, wallStart: 2100, monotonicStart: 0 });
		expect(reply.request.expiresAt).toBe(2350);
	});
	it("clips to original persisted claim expiry rather than extending it", async () => {
		const f = fixture(),
			reply = await f.client().read(f.input, { ...f.window, expiresAt: 2300 });
		expect(reply.request.expiresAt).toBe(2300);
	});
	it.each([
		"http://source.invalid",
		"https://user:password@source.invalid",
		"https://source.invalid/path",
		"https://source.invalid/?next=foo",
		"https://source.invalid/#fragment",
		"not-an-origin",
	])("rejects unsafe origin %s", (origin) => {
		const f = fixture();
		expect(
			() => new ExecutionControlPlanClient({ ...f.options, origin }),
		).toThrow("EXECUTION_CONTROL_PLAN_UNAVAILABLE");
	});
	it.each(["wall", "mono"])(
		"rejects %s expiry after trust without network continuation",
		async (kind) => {
			const f = fixture();
			f.requestTrust.mockImplementationOnce(async () => {
				if (kind === "wall") {
					f.wall(2450);
				} else {
					f.mono(350);
				}
				return f.f.trust;
			});
			await expect(f.client().read(f.input, f.window)).rejects.toThrow(
				"EXECUTION_CONTROL_PLAN_UNAVAILABLE",
			);
			expect(f.transport).not.toHaveBeenCalled();
		},
	);
	it.each(["wall", "mono"])(
		"rejects %s expiry after response before decode/current-trust",
		async (kind) => {
			const f = fixture(),
				original = f.transport.getMockImplementation()!;
			f.transport.mockImplementationOnce(async (...args) => {
				const response = await original(...args);
				if (kind === "wall") {
					f.wall(2450);
				} else {
					f.mono(350);
				}
				return response;
			});
			await expect(f.client().read(f.input, f.window)).rejects.toThrow(
				"EXECUTION_CONTROL_PLAN_UNAVAILABLE",
			);
			expect(f.requestTrust).toHaveBeenCalledTimes(1);
		},
	);
	it("rejects current backend revocation after body streaming", async () => {
		const f = fixture();
		f.requestTrust
			.mockImplementationOnce(async () => f.f.trust)
			.mockImplementationOnce(async () => {
				const trust = structuredClone(f.f.trust);
				trust.keys.find((k) => k.role === "backend-response")!.status =
					"revoked";
				return trust;
			});
		await expect(f.client().read(f.input, f.window)).rejects.toThrow(
			"EXECUTION_CONTROL_PLAN_UNAVAILABLE",
		);
	});
	it("rejects private signer/public enrollment mismatch before network", async () => {
		const f = fixture();
		f.options.signer.privateKey = f.f.backendPrivateKey;
		await expect(f.client().read(f.input, f.window)).rejects.toThrow(
			"EXECUTION_CONTROL_PLAN_UNAVAILABLE",
		);
		expect(f.transport).not.toHaveBeenCalled();
	});
	it("does not retry a lost response acknowledgement", async () => {
		const f = fixture();
		f.transport.mockRejectedValueOnce(
			new Error("PUBLIC synthetic transport uncertainty"),
		);
		await expect(f.client().read(f.input, f.window)).rejects.toThrow(
			"EXECUTION_CONTROL_PLAN_UNAVAILABLE",
		);
		expect(f.transport).toHaveBeenCalledTimes(1);
	});
	it.each([
		"oversize-header",
		"oversize-stream",
		"bad-utf8",
		"http-error",
		"invalid-json",
	])("rejects %s response without another request", async (kind) => {
		const f = fixture();
		f.transport.mockImplementationOnce(async () =>
			kind === "oversize-header"
				? new Response("{}", { headers: { "content-length": "524289" } })
				: kind === "oversize-stream"
					? new Response(new Uint8Array(524289))
					: kind === "bad-utf8"
						? new Response(new Uint8Array([0xff]))
						: kind === "http-error"
							? new Response("{}", { status: 500 })
							: new Response("{invalid"),
		);
		await expect(f.client().read(f.input, f.window)).rejects.toThrow(
			"EXECUTION_CONTROL_PLAN_UNAVAILABLE",
		);
		expect(f.transport).toHaveBeenCalledTimes(1);
	});
	it("rejects raw input getters without evaluating them", async () => {
		const f = fixture(),
			getter = vi.fn(() => f.input.subject);
		await expect(
			f.client().read(
				{
					...f.input,
					get subject() {
						return getter();
					},
				},
				f.window,
			),
		).rejects.toThrow("EXECUTION_CONTROL_PLAN_UNAVAILABLE");
		expect(getter).not.toHaveBeenCalled();
		expect(f.transport).not.toHaveBeenCalled();
	});
	it("times out hung trust and prevents its late continuation", async () => {
		vi.useFakeTimers();
		const f = fixture();
		let resolve!: (value: typeof f.f.trust) => void;
		f.requestTrust.mockImplementationOnce(
			() =>
				new Promise((done) => {
					resolve = done;
				}),
		);
		const operation = expect(
			f.client().read(f.input, f.window),
		).rejects.toThrow("EXECUTION_CONTROL_PLAN_UNAVAILABLE");
		await vi.advanceTimersByTimeAsync(250);
		await operation;
		resolve(f.f.trust);
		await Promise.resolve();
		await Promise.resolve();
		expect(f.transport).not.toHaveBeenCalled();
	});
	it("retains the poisoned closed state after expiry even if clocks recover", async () => {
		const f = fixture();
		f.wall(2450);
		await expect(f.client().read(f.input, f.window)).rejects.toThrow(
			"EXECUTION_CONTROL_PLAN_UNAVAILABLE",
		);
		f.wall(2200);
		expect(f.transport).not.toHaveBeenCalled();
	});
}
describe(
	"private bounded Source plan READ transport, not effect authority",
	clientTests,
);
