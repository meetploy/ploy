import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";

import ts from "typescript";
import { afterEach, describe, expect, test, vi } from "vitest";

import { SERVICE_UNAVAILABLE_RUNTIME_CODE } from "@meetploy/shared";

const ENGINE = loadRuntime(
	readFileSync(
		new URL("../../../shared/src/workflow-step-runtime.ts", import.meta.url),
		"utf8",
	),
) as unknown as {
	formatErrorForStorage: (error: unknown) => string;
	createWorkflowRuntime: (options: {
		post: (path: string, body: string) => Promise<Response>;
		formatError: (error: unknown) => string;
	}) => {
		executeWorkflow: (
			id: string,
			fn: (context: { step: Step }) => Promise<unknown>,
			input: unknown,
			env: unknown,
			retries?: number,
			onError?: () => Promise<void>,
		) => Promise<unknown>;
	};
};
const SHARED_CODE = loadRuntime(
	readFileSync(
		new URL("../../../shared/src/workflow-runtime.ts", import.meta.url),
		"utf8",
	),
) as unknown as {
	WORKFLOW_RUNTIME_CODE: string;
	WORKFLOW_STEP_RUNTIME_JS: string;
	FORMAT_ERROR_FOR_STORAGE_JS: string;
};
const WORKFLOW_RUNTIME_CODE = SHARED_CODE.WORKFLOW_RUNTIME_CODE;
const { POST, registerHandlers } = loadRuntime(
	readFileSync(
		new URL("../../../nextjs/src/handler.ts", import.meta.url),
		"utf8",
	),
) as unknown as {
	POST: (request: Request) => Promise<Response>;
	registerHandlers: (handlers: {
		workflows?: Record<
			string,
			{
				handler: (context: { step: Step }) => Promise<unknown>;
				onError?: () => Promise<void>;
			}
		>;
	}) => void;
};

const PRODUCTION_CODE = (
	loadRuntime(
		readFileSync(
			new URL(
				"../../../../apps/handler/src/workflow-runtime-code.ts",
				import.meta.url,
			),
			"utf8",
		),
	) as unknown as { WORKFLOW_RUNTIME_CODE: string }
).WORKFLOW_RUNTIME_CODE;

interface Step {
	run: <T>(
		name: string,
		fn: () => T | Promise<T>,
		options?: { retries?: number | false },
	) => Promise<T>;
	sleep: (ms: number) => Promise<void>;
}
interface Runtime {
	createStepContext: (id: string, url: string, retries?: number) => Step;
	executeWorkflow: (
		id: string,
		fn: (context: { step: Step }) => Promise<unknown>,
		input: unknown,
		env: unknown,
		url: string,
		retries?: number,
		onError?: () => Promise<void>,
	) => Promise<unknown>;
}
function loadRuntime(code: string): Runtime {
	const js = ts.transpileModule(code, {
		compilerOptions: {
			target: ts.ScriptTarget.ES2022,
			module: ts.ModuleKind.CommonJS,
		},
	}).outputText;
	const exports = {};
	const initialize = runInThisContext(
		"(function(exports, require) {" + js + "})",
	) as (exports: object, require: (name: string) => unknown) => void;
	initialize(exports, (name: string) => {
		if (name === "./workflow-step-runtime.js") {
			return ENGINE;
		}
		if (name === "@meetploy/shared") {
			return { ...SHARED_CODE, SERVICE_UNAVAILABLE_RUNTIME_CODE };
		}
		if (name === "./context.js") {
			return { getPloyContext: () => ({ env: {} }) };
		}
		if (name === "./handlers-source.js") {
			return { importPloyHandlers: async () => undefined };
		}
		return {
			runWithWorkflowLogContext: (_context: unknown, fn: () => unknown) => fn(),
		};
	});
	return exports as Runtime;
}
const runtimes: [string, () => Runtime][] = [
	[
		"generated local",
		() => adaptRuntime(loadRuntime(WORKFLOW_RUNTIME_CODE).executeWorkflow),
	],
	[
		"shared durable engine",
		() =>
			adaptRuntime((id, fn, input, env, url, retries, onError) =>
				ENGINE.createWorkflowRuntime({
					post: (path, body) =>
						fetch(url + "/workflow/" + path, {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body,
						}),
					formatError: ENGINE.formatErrorForStorage,
				}).executeWorkflow(id, fn, input, env, retries, onError),
			),
	],
	[
		"generated production",
		() => {
			const runtime = loadRuntime(PRODUCTION_CODE) as unknown as {
				executeWorkflow: (
					id: string,
					fn: (context: { step: Step }) => Promise<unknown>,
					input: unknown,
					env: unknown,
					service: unknown,
					endpoint: string,
					retries?: number,
					onError?: () => Promise<void>,
				) => Promise<unknown>;
			};
			return adaptRuntime((id, fn, input, env, url, retries, onError) =>
				runtime.executeWorkflow(
					id,
					fn,
					input,
					env,
					{ fetch: (path: string, init: RequestInit) => fetch(path, init) },
					url + "/workflow/",
					retries,
					onError,
				),
			);
		},
	],
	["Next.js development route", () => adaptRuntime(executeNextWorkflow)],
];
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
for (const [name, load] of runtimes) {
	describe(name, () => {
		test("lost step completion acknowledgement never repeats a successful callback", async () => {
			vi.useFakeTimers();
			const paths: string[] = [];
			let completions = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string) => {
					paths.push(url);
					if (url.endsWith("step/complete") && completions++ === 0) {
						throw new Error("lost acknowledgement");
					}
					return Response.json({ success: true });
				}),
			);
			const callback = vi.fn(() => "charged");
			const result = load()
				.createStepContext("exec", "http://workflow")
				.run("charge", callback, { retries: 2 });
			const check = expect(result).resolves.toBe("charged");
			await vi.runAllTimersAsync();
			await check;
			expect(callback).toHaveBeenCalledTimes(1);
			expect(paths.filter((path) => path.endsWith("step/retry"))).toHaveLength(
				0,
			);
		});
		test("lost workflow completion acknowledgement never marks successful workflow failed", async () => {
			vi.useFakeTimers();
			const paths: string[] = [];
			let completions = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string) => {
					paths.push(url);
					if (url.endsWith("/workflow/complete") && completions++ === 0) {
						throw new Error("lost acknowledgement");
					}
					return Response.json({ success: true });
				}),
			);
			const onError = vi.fn(async () => {});
			const callback = vi.fn(async () => "done");
			const result = load().executeWorkflow(
				"exec",
				callback,
				{},
				{},
				"http://workflow",
				2,
				onError,
			);
			const check = expect(result).resolves.toBe("done");
			await vi.runAllTimersAsync();
			await check;
			expect(callback).toHaveBeenCalledTimes(1);
			expect(onError).not.toHaveBeenCalled();
			expect(paths.filter((path) => path.endsWith("/fail"))).toHaveLength(0);
		});
	});
}
async function settle(result: Promise<unknown>) {
	const outcome = result.then(
		(value) => ({ value, error: undefined }),
		(error: unknown) => ({ value: undefined, error }),
	);
	await vi.runAllTimersAsync();
	return await outcome;
}
async function executeNextWorkflow(
	id: string,
	fn: (context: { step: Step }) => Promise<unknown>,
	input: unknown,
	_env: unknown,
	_url: string,
	_retries?: number,
	onError?: () => Promise<void>,
) {
	vi.stubGlobal("__PLOY_DEV_CONTEXT__", { env: {} });
	registerHandlers({ workflows: { test: { handler: fn, onError } } });
	const response = await POST(
		new Request("http://next/ploy-handler", {
			method: "POST",
			headers: {
				"X-Ploy-Workflow-Execution": "true",
				"X-Ploy-Workflow-Name": "test",
				"X-Ploy-Execution-Id": id,
			},
			body: JSON.stringify(input),
		}),
	);
	const result = (await response.json()) as {
		output?: unknown;
		error?: string;
		acknowledgementPending?: boolean;
	};
	if (!response.ok || result.acknowledgementPending) {
		throw new Error(result.error);
	}
	return result.output;
}
function contractCases(load: () => Runtime) {
	function setup(
		reply?: (
			path: string,
			body: Record<string, unknown>,
		) => Response | Promise<Response>,
	) {
		vi.useFakeTimers();
		vi.spyOn(console, "info").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		const calls: {
			path: string;
			body: Record<string, unknown>;
			encoded: string;
		}[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init: RequestInit) => {
				const path = new URL(url).pathname.slice("/workflow/".length);
				const encoded = String(init.body);
				const body = JSON.parse(encoded) as Record<string, unknown>;
				calls.push({ path, body, encoded });
				return reply
					? await reply(path, body)
					: Response.json({ success: true });
			}),
		);
		const onError = vi.fn(async () => {});
		const execute = (fn: (context: { step: Step }) => Promise<unknown>) =>
			load().executeWorkflow("exec", fn, {}, {}, "http://workflow", 3, onError);
		return { calls, onError, execute };
	}
	const failed = (path: string) =>
		path.endsWith("fail") || path === "step/retry";
	test.each(["HTTP 503", "invalid JSON"])(
		"transient step completion %s retries identical acknowledgement only",
		async (fault) => {
			let completions = 0;
			const { calls, execute, onError } = setup((path) => {
				if (path === "step/complete" && completions++ === 0) {
					return fault === "HTTP 503"
						? new Response("unavailable", { status: 503 })
						: new Response("not json");
				}
				return Response.json({ success: true });
			});
			const callback = vi.fn(() => "charged");
			expect(
				await settle(
					execute(({ step }) => step.run("charge", callback, { retries: 2 })),
				),
			).toEqual({ value: "charged", error: undefined });
			expect(callback).toHaveBeenCalledTimes(1);
			const acknowledgements = calls.filter(
				(call) => call.path === "step/complete",
			);
			expect(acknowledgements).toHaveLength(2);
			expect(acknowledgements[0].encoded).toBe(acknowledgements[1].encoded);
			expect(calls.filter((call) => failed(call.path))).toHaveLength(0);
			expect(onError).not.toHaveBeenCalled();
		},
	);
	test.each(["step/complete", "complete"])(
		"exhausted %s acknowledgement never marks successful work failed",
		async (target) => {
			const { calls, execute, onError } = setup((path) =>
				path === target
					? new Response("unavailable", { status: 503 })
					: Response.json({ success: true }),
			);
			const callback = vi.fn(() => "charged");
			expect(
				(
					await settle(
						execute(({ step }) => step.run("charge", callback, { retries: 2 })),
					)
				).error,
			).toBeInstanceOf(Error);
			expect(callback).toHaveBeenCalledTimes(1);
			expect(calls.filter((call) => call.path === target)).toHaveLength(3);
			expect(calls.filter((call) => failed(call.path))).toHaveLength(0);
			expect(onError).not.toHaveBeenCalled();
		},
	);
	test.each(["step/start", "step/complete", "complete"])(
		"HTTP 401 on %s is checked and never retried",
		async (target) => {
			const { calls, execute, onError } = setup((path) =>
				path === target
					? new Response("unauthorized", { status: 401 })
					: Response.json({ success: true }),
			);
			const callback = vi.fn(() => "ok");
			expect(
				(
					await settle(
						execute(({ step }) => step.run("test", callback, { retries: 2 })),
					)
				).error,
			).toBeInstanceOf(Error);
			expect(callback).toHaveBeenCalledTimes(target === "step/start" ? 0 : 1);
			expect(calls.filter((call) => call.path === target)).toHaveLength(1);
			expect(calls.filter((call) => failed(call.path))).toHaveLength(0);
			expect(onError).not.toHaveBeenCalled();
		},
	);
	test("application acknowledgement rejection is checked", async () => {
		const { calls, execute } = setup((path) =>
			Response.json({ success: path !== "step/complete" }),
		);
		const callback = vi.fn(() => "ok");
		expect(
			(
				await settle(
					execute(({ step }) => step.run("test", callback, { retries: 2 })),
				)
			).error,
		).toBeInstanceOf(Error);
		expect(callback).toHaveBeenCalledTimes(1);
		expect(calls.filter((call) => failed(call.path))).toHaveLength(0);
	});
	test("callback errors retain bounded retries and attempt metadata", async () => {
		const { calls, execute, onError } = setup();
		const callback = vi.fn(() => {
			throw new Error("callback failed");
		});
		expect(
			(
				await settle(
					execute(({ step }) => step.run("test", callback, { retries: 2 })),
				)
			).error,
		).toBeInstanceOf(Error);
		expect(callback).toHaveBeenCalledTimes(3);
		expect(
			calls
				.filter((call) => call.path === "step/retry")
				.map((call) => call.body.attempt),
		).toEqual([1, 2]);
		expect(calls.find((call) => call.path === "step/fail")?.body).toMatchObject(
			{ attempt: 3, maxRetries: 2 },
		);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(calls.at(-1)?.path).toBe("fail");
	});
	test.each([false, 0] as const)(
		"retries: %s opts out of callback retries",
		async (retries) => {
			const { calls, execute } = setup();
			const callback = vi.fn(() => {
				throw new Error("non-idempotent effect");
			});
			await settle(
				execute(({ step }) => step.run("charge", callback, { retries })),
			);
			expect(callback).toHaveBeenCalledTimes(1);
			expect(calls.filter((call) => call.path === "step/retry")).toHaveLength(
				0,
			);
		},
	);
	test.each(["step/retry", "step/fail", "fail"])(
		"failed %s acknowledgement is surfaced without another callback",
		async (target) => {
			const { calls, execute } = setup((path) =>
				path === target
					? new Response("unavailable", { status: 503 })
					: Response.json({ success: true }),
			);
			const callback = vi.fn(() => {
				throw new Error("callback failed");
			});
			const result = await settle(
				execute(({ step }) =>
					step.run("test", callback, {
						retries: target === "step/retry" ? 2 : 0,
					}),
				),
			);
			expect(result.error).toBeInstanceOf(Error);
			expect((result.error as Error).message).toContain(
				"acknowledgement failed",
			);
			expect(callback).toHaveBeenCalledTimes(1);
			expect(calls.filter((call) => call.path === target)).toHaveLength(
				target === "step/retry" ? 1 : 3,
			);
			if (target !== "fail") {
				expect(calls.filter((call) => call.path === "fail")).toHaveLength(0);
			}
		},
	);
	test("completed sleep replay skips its timer and preserves next step index", async () => {
		const { calls, execute } = setup((path, body) =>
			Response.json({
				success: true,
				alreadyCompleted:
					path === "step/start" && String(body.stepName).startsWith("__sleep_"),
			}),
		);
		const started = Date.now();
		expect(
			(
				await settle(
					execute(async ({ step }) => {
						await step.sleep(60000);
						return await step.run("next", () => "done");
					}),
				)
			).value,
		).toBe("done");
		expect(Date.now()).toBe(started);
		expect(
			calls
				.filter((call) => call.path === "step/start")
				.map((call) => call.body.stepIndex),
		).toEqual([0, 1]);
		expect(calls.filter((call) => call.path === "step/complete")).toHaveLength(
			1,
		);
	});
	test("failed sleep start never waits or acknowledges completion", async () => {
		const { calls, execute } = setup(
			() => new Response("unavailable", { status: 503 }),
		);
		const started = Date.now();
		expect(
			(await settle(execute(({ step }) => step.sleep(60000)))).error,
		).toBeInstanceOf(Error);
		expect(Date.now()).toBe(started);
		expect(calls.map((call) => call.path)).toEqual(["step/start"]);
	});
	test("unfinished sleep waits once while completion acknowledgement retries", async () => {
		let attempts = 0;
		const { execute } = setup((path) => {
			if (path === "step/complete" && attempts++ === 0) {
				throw new Error("lost acknowledgement");
			}
			return Response.json({ success: true });
		});
		const started = Date.now();
		expect(
			(
				await settle(
					execute(async ({ step }) => {
						await step.sleep(60000);
						return "done";
					}),
				)
			).value,
		).toBe("done");
		expect(Date.now() - started).toBe(60100);
	});
	test("unserializable successful output is not a callback failure", async () => {
		const { calls, execute, onError } = setup();
		const callback = vi.fn(() => {
			const value: { self?: unknown } = {};
			value.self = value;
			return value;
		});
		expect(
			(
				await settle(
					execute(({ step }) => step.run("test", callback, { retries: 2 })),
				)
			).error,
		).toBeInstanceOf(Error);
		expect(callback).toHaveBeenCalledTimes(1);
		expect(calls.filter((call) => failed(call.path))).toHaveLength(0);
		expect(onError).not.toHaveBeenCalled();
	});
	test("catching a step acknowledgement error cannot mark workflow failed", async () => {
		const { calls, execute, onError } = setup((path) =>
			path === "step/complete"
				? new Response("unavailable", { status: 503 })
				: Response.json({ success: true }),
		);
		expect(
			(
				await settle(
					execute(async ({ step }) => {
						try {
							await step.run("test", () => "done");
						} catch {
							/* User catches infrastructure error. */
						}
						throw new Error("wrapped");
					}),
				)
			).error,
		).toBeInstanceOf(Error);
		expect(
			calls.filter((call) => failed(call.path) || call.path === "complete"),
		).toHaveLength(0);
		expect(onError).not.toHaveBeenCalled();
	});
	test.each(["step/complete", "complete"])(
		"malformed success response on %s is not silently accepted",
		async (target) => {
			const { calls, execute, onError } = setup((path) =>
				Response.json(path === target ? {} : { success: true }),
			);
			const callback = vi.fn(() => "done");
			expect(
				(await settle(execute(({ step }) => step.run("test", callback)))).error,
			).toBeInstanceOf(Error);
			expect(callback).toHaveBeenCalledTimes(1);
			expect(calls.filter((call) => failed(call.path))).toHaveLength(0);
			expect(onError).not.toHaveBeenCalled();
		},
	);
	test("sleep completion exhaustion cannot fail the workflow", async () => {
		const { calls, execute, onError } = setup((path) =>
			path === "step/complete"
				? new Response("unavailable", { status: 503 })
				: Response.json({ success: true }),
		);
		const started = Date.now();
		expect(
			(await settle(execute(({ step }) => step.sleep(1000)))).error,
		).toBeInstanceOf(Error);
		expect(Date.now() - started).toBe(1300);
		expect(calls.filter((call) => failed(call.path))).toHaveLength(0);
		expect(onError).not.toHaveBeenCalled();
	});
	test("nested acknowledgement errors do not retry enclosing callbacks", async () => {
		const { calls, execute } = setup((path) =>
			path === "step/complete"
				? new Response("unavailable", { status: 503 })
				: Response.json({ success: true }),
		);
		const outer = vi.fn(
			async (step: Step) => await step.run("inner", () => "done"),
		);
		expect(
			(
				await settle(
					execute(({ step }) =>
						step.run("outer", () => outer(step), { retries: 2 }),
					),
				)
			).error,
		).toBeInstanceOf(Error);
		expect(outer).toHaveBeenCalledTimes(1);
		expect(calls.filter((call) => failed(call.path))).toHaveLength(0);
	});
	test.each([-1, Infinity, NaN, 0.5])(
		"invalid retry count %s fails before callback execution",
		async (retries) => {
			const { execute } = setup();
			const callback = vi.fn(() => "not run");
			expect(
				(
					await settle(
						execute(({ step }) => step.run("test", callback, { retries })),
					)
				).error,
			).toBeInstanceOf(Error);
			expect(callback).not.toHaveBeenCalled();
		},
	);
}
for (const [name, load] of runtimes) {
	describe(name + " contract", () => {
		contractCases(load);
	});
}
afterEach(() => {
	vi.restoreAllMocks();
	registerHandlers({});
});
function adaptRuntime(executeWorkflow: Runtime["executeWorkflow"]): Runtime {
	return {
		executeWorkflow,
		createStepContext: (id, url, retries) => ({
			run: <T>(
				name: string,
				fn: () => T | Promise<T>,
				options?: { retries?: number | false },
			) =>
				executeWorkflow(
					id,
					({ step }) => step.run(name, fn, options),
					{},
					{},
					url,
					retries,
				) as Promise<T>,
			sleep: async (ms: number) => {
				await executeWorkflow(
					id,
					({ step }) => step.sleep(ms),
					{},
					{},
					url,
					retries,
				);
			},
		}),
	};
}
