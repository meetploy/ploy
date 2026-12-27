import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest, createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as serveModule from "@/serve.js";

import type { ResolvedDeployment } from "@/api.js";
import type { BuildManifest } from "@/load.js";

/**
 * Runs the worker that the handler generates in the real runtime: the module
 * set, flags and bindings are the ones it passes to the loader, and one service
 * that answers with what it was sent stands in for all platform services.
 */
const APP = `
const responses = [];
let finished = false;
const context = () => globalThis[Symbol.for("__ploy-context__")];

export default {
	async fetch(request, env, ctx) {
		const { pathname } = new URL(request.url);
		if (pathname === "/render") {
			// What a framework does: a response is made while the request runs, and
			// something the request holds, such as an abort listener, refers to it.
			const response = new Response("rendered");
			request.signal.response = request.response = response;
			responses.push(new WeakRef(response));
			return response;
		}
		if (pathname === "/kept") {
			for (let i = 0; i < 5; i++) {
				await scheduler.wait(5);
				gc();
			}
			return Response.json(responses.filter((ref) => ref.deref()).length);
		}
		if (pathname === "/context") {
			const { cf, ctx: contextCtx, env: contextEnv, request: stored } = context();
			request.headers.set("X-Changed", "by the app");
			return Response.json({
				url: stored.url,
				method: stored.method,
				headers: Object.fromEntries(stored.headers),
				sameEnv: contextEnv === env,
				sameCtx: contextCtx === ctx,
				hasCf: "cf" in context() && cf === request.cf,
			});
		}
		if (pathname === "/trigger") {
			const traceId = request.headers.get("X-New-Trace");
			if (traceId) request.headers.set("X-Trace-Id", traceId);
			return Response.json(await env.FLOW.trigger({}));
		}
		if (pathname === "/service") {
			return await env.API.fetch("/orders?page=2", { method: "PUT", body: "{}" });
		}
		if (pathname === "/asset-path") return await env.ASSETS.fetch("/logo.png?v=1");
		if (pathname === "/asset-url") return await env.ASSETS.fetch(new URL("https://other.example/a.js"));
		if (pathname.startsWith("/assets/")) return await env.ASSETS.fetch(request);
		if (pathname === "/later") {
			context().ctx.waitUntil(
				scheduler.wait(50).then(async () => {
					const response = await env.ASSETS.fetch("/after");
					finished = (await response.json()).url;
				}),
			);
			return new Response("first");
		}
		if (pathname === "/finished") return Response.json(finished);
		return new Response("ready");
	},
};`;

const ECHO = `
export default {
	async fetch(request) {
		const { url, method } = request;
		const headers = Object.fromEntries(request.headers);
		const status = "if-none-match" in headers ? 304 : "range" in headers ? 206 : 200;
		if (status === 304) return new Response(null, { status, headers: { ETag: headers["if-none-match"] } });
		return Response.json(
			{ url, method, headers, body: await request.text() },
			{ status, headers: { "X-Asset": "yes" } },
		);
	},
};`;

const ROUTER = `
export default {
	fetch: (request, env) => env[request.headers.get("Test-Worker")].fetch(request),
};`;

const MANIFEST: BuildManifest = { version: 1, mainModule: "index.js" };

/** Every binding whose facade the wrapper puts on the app's env. */
const WORKERS: Record<
	string,
	{
		deployment?: Partial<ResolvedDeployment>;
		manifest?: Partial<BuildManifest>;
	}
> = {
	none: {},
	assets: { manifest: { assets: { binding: "ASSETS" } } },
	service: {
		deployment: {
			serviceBindings: [
				{
					bindingName: "API",
					targetProjectId: "target",
					targetDeploymentId: "target-deployment",
					targetHost: "api.example",
				},
			],
		},
	},
	database: {
		deployment: { databaseBindings: [{ bindingName: "DB", databaseId: "db" }] },
	},
	queue: {
		deployment: {
			queueBindings: [{ bindingName: "QUEUE", queueId: "q", queueName: "q" }],
		},
	},
	cache: {
		deployment: {
			cacheBindings: [{ bindingName: "CACHE", cacheId: "c", cacheName: "c" }],
		},
	},
	state: {
		deployment: {
			stateBindings: [{ bindingName: "STATE", stateId: "s", stateName: "s" }],
		},
	},
	files: {
		deployment: { fsBindings: [{ bindingName: "FS", fsId: "f", fsName: "f" }] },
	},
	workflow: {
		deployment: {
			workflowBindings: [
				{ bindingName: "FLOW", workflowId: "w", workflowName: "w" },
			],
		},
	},
	timer: {
		deployment: {
			timerBindings: [{ bindingName: "TIMER", timerId: "t", timerName: "t" }],
		},
	},
	auth: {
		deployment: { authBinding: { bindingName: "AUTH", databaseId: "db" } },
	},
	email: { deployment: { emailBinding: { bindingName: "EMAIL" } } },
	AI: { deployment: { ai: true } },
	sandbox: { deployment: { sandboxBindings: [{ bindingName: "SANDBOX" }] } },
	"Next.js cache": { manifest: { nextjs: { cache: "isr" } } },
};

let directory: string;
let runtime: ChildProcess;
let port: number;

interface LoadedWorker {
	mainModule: string;
	compatibilityDate: string;
	compatibilityFlags: string[];
	modules: Record<string, { js: string }>;
	env: Record<string, unknown>;
}

/** What the handler passes to the loader for a deployment. */
async function loadedWorker({
	deployment,
	manifest,
}: (typeof WORKERS)[string]): Promise<LoadedWorker> {
	let load: () => Promise<unknown> = async () => undefined;
	const binding = () => ({});
	const response = await serveModule.PloyPreflightService.fetch(
		new Request("http://handler-preflight/preflight", {
			method: "POST",
			body: JSON.stringify({
				projectId: "project",
				deploymentId: "deployment",
			}),
		}),
		{
			loader: {
				get: (_id: string | null, factory: () => Promise<unknown>) => {
					load = factory;
					return {
						getEntrypoint: () => ({
							fetch: async () => new Response(null, { status: 204 }),
						}),
					};
				},
			},
			internal: {
				fetch: async () =>
					Response.json({
						projectId: "project",
						deploymentId: "deployment",
						projectKind: "dynamic",
						organizationId: "org",
						...deployment,
					}),
			},
			s3: {
				fetch: async (url: string | Request) => {
					if (String(url).endsWith("/deployment/ploy-manifest.json")) {
						return Response.json({ ...MANIFEST, ...manifest });
					}
					return String(url).endsWith("/deployment/index.js")
						? new Response(APP)
						: new Response("<Error><Code>NoSuchKey</Code></Error>", {
								status: 404,
							});
				},
			},
			memoryCache: { read: vi.fn() },
			ai: {},
			PUBLIC_PROTOCOL: "https",
			S3_BUCKET: "ploy",
			S3_ENDPOINT: "http://s3.local",
			S3_REGION: "us-east-1",
			S3_ACCESS_KEY_ID: "key",
			S3_SECRET_ACCESS_KEY: "secret",
		} as never,
		{
			exports: {
				PloyScopedService: binding,
				PloyDeploymentService: binding,
				PloyAiTokenService: binding,
			},
		} as never,
	);
	expect(response.status).toBe(200);
	return (await load()) as LoadedWorker;
}

function call(
	worker: string,
	path: string,
	{
		method = "GET",
		headers = {},
	}: { method?: string; headers?: Record<string, string> } = {},
): Promise<{
	status?: number;
	headers: Record<string, unknown>;
	body: string;
}> {
	return new Promise((accept, reject) => {
		httpRequest(
			`http://127.0.0.1:${port}${path}`,
			{
				method,
				headers: { Host: "app.example", "Test-Worker": worker, ...headers },
			},
			(response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("error", reject);
				response.on("end", () =>
					accept({
						status: response.statusCode,
						headers: response.headers,
						body: Buffer.concat(chunks).toString(),
					}),
				);
			},
		)
			.on("error", reject)
			.end();
	});
}

async function json(...args: Parameters<typeof call>) {
	return JSON.parse((await call(...args)).body) as {
		url: string;
		method: string;
		headers: Record<string, string>;
		body: string;
	} & Record<string, unknown>;
}

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), "ploy-wrapper-runtime-"));
	const socket = createServer();
	socket.listen(0, "127.0.0.1");
	await once(socket, "listening");
	port = (socket.address() as { port: number }).port;
	await new Promise((done) => socket.close(done));

	const text = JSON.stringify;
	const services = [];
	for (const [name, worker] of Object.entries(WORKERS)) {
		const { mainModule, modules, env, ...compatibility } =
			await loadedWorker(worker);
		const names = [
			mainModule,
			...Object.keys(modules).filter((key) => key !== mainModule),
		];
		for (const key of names) {
			const file = join(directory, name, key);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, modules[key].js);
		}
		services.push(`(name = ${text(name)}, worker = (
	compatibilityDate = ${text(compatibility.compatibilityDate)},
	compatibilityFlags = ${text(compatibility.compatibilityFlags)},
	modules = [${names.map((key) => `(name = ${text(key)}, esModule = embed ${text(`${name}/${key}`)})`).join(", ")}],
	bindings = [${Object.keys(env)
		.map((key) =>
			key === "vars"
				? '(name = "vars", json = "{}")'
				: `(name = ${text(key)}, service = "echo")`,
		)
		.join(", ")}]))`);
	}
	await writeFile(join(directory, "echo.js"), ECHO);
	await writeFile(join(directory, "router.js"), ROUTER);
	await writeFile(
		join(directory, "test.capnp"),
		`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
	v8Flags = ["--expose-gc"],
	services = [
		(name = "router", worker = (compatibilityDate = "2025-09-15", modules = [(name = "router.js", esModule = embed "router.js")], bindings = [${Object.keys(
			WORKERS,
		)
			.map((name) => `(name = ${text(name)}, service = ${text(name)})`)
			.join(", ")}])),
		(name = "echo", worker = (compatibilityDate = "2025-09-15", modules = [(name = "echo.js", esModule = embed "echo.js")])),
		${services.join(",\n")}
	],
	sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "router")]
);`,
	);
	runtime = spawn(
		process.env.WORKERD_BIN ??
			resolve(import.meta.dirname, "../node_modules/.bin/workerd"),
		["serve", "--experimental", join(directory, "test.capnp")],
		{ stdio: "ignore", detached: true },
	);
	await vi.waitFor(
		async () => expect((await call("none", "/")).status).toBe(200),
		{ timeout: 15_000, interval: 100 },
	);
});

afterAll(async () => {
	if (runtime?.exitCode === null) {
		const exited = once(runtime, "exit");
		process.kill(-runtime.pid!, "SIGTERM");
		await exited;
	}
	await rm(directory, { recursive: true, force: true });
});

describe("memory of finished requests", () => {
	const REQUESTS = 50;

	it.each(Object.keys(WORKERS))(
		"releases them for a worker with binding: %s",
		async (worker) => {
			for (let i = 0; i < REQUESTS; i++) {
				expect((await call(worker, "/render")).body).toBe("rendered");
			}
			// The last few may still be in use by the runtime.
			expect(Number((await call(worker, "/kept")).body)).toBeLessThan(5);
		},
	);
});

describe("what the app sees of its request", () => {
	it("offers url, method and the current headers in getPloyContext()", async () => {
		const seen = await json("none", "/context?a=1", {
			method: "POST",
			headers: { "X-Custom": "sent", "X-Ploy-Secret": "platform" },
		});

		expect(seen).toMatchObject({
			url: "https://app.example/context?a=1",
			method: "POST",
			sameEnv: true,
			sameCtx: true,
			hasCf: true,
		});
		expect(seen.headers).toMatchObject({
			"x-custom": "sent",
			"x-changed": "by the app",
			"x-forwarded-proto": "https",
		});
		expect(seen.headers["x-trace-id"]).toMatch(/^[0-9a-f]{32}$/);
		expect(seen.headers).not.toHaveProperty("x-ploy-secret");
	});

	it("gives a workflow the request's trace ID, also one the app set", async () => {
		const headers = { "X-Trace-Id": "a".repeat(32) };
		const sent = await json("workflow", "/trigger", { headers });
		expect(JSON.parse(sent.body)).toEqual({
			input: {},
			traceId: "a".repeat(32),
		});

		const changed = await json("workflow", "/trigger", {
			headers: { ...headers, "X-New-Trace": "b".repeat(32) },
		});
		expect(JSON.parse(changed.body)).toEqual({
			input: {},
			traceId: "b".repeat(32),
		});
	});

	it("runs waitUntil() work of getPloyContext() after the answer", async () => {
		expect((await call("assets", "/later")).body).toBe("first");
		await vi.waitFor(async () =>
			expect(JSON.parse((await call("assets", "/finished")).body)).toBe(
				"http://app.example/after",
			),
		);
	});
});

describe("service bindings", () => {
	it("send the call with the caller's trace context alone", async () => {
		const traceparent = `00-${"c".repeat(32)}-${"d".repeat(16)}-01`;
		const seen = await json("service", "/service", {
			headers: {
				traceparent,
				"X-Trace-Id": "c".repeat(32),
				"X-Request-Id": "caller",
				Cookie: "session=caller",
			},
		});

		expect(seen).toMatchObject({
			url: "http://api.example/orders?page=2",
			method: "PUT",
			body: "{}",
		});
		expect(seen.headers).toMatchObject({
			traceparent,
			"x-trace-id": "c".repeat(32),
		});
		expect(seen.headers).not.toHaveProperty("x-request-id");
		expect(seen.headers).not.toHaveProperty("cookie");
	});
});

describe("assets binding", () => {
	const correlation = {
		"X-Request-Id": "request",
		"X-Trace-Id": "e".repeat(32),
	};

	it("resolves a path against the request's URL", async () => {
		const seen = await json("assets", "/asset-path", { headers: correlation });

		expect(seen).toMatchObject({
			url: "http://app.example/logo.png?v=1",
			method: "GET",
		});
		expect(seen.headers).toMatchObject({
			"x-ploy-asset-fetch": "deployment",
			"x-ploy-host": "app.example",
			"x-request-id": "request",
			"x-trace-id": "e".repeat(32),
		});
	});

	it("keeps an absolute URL", async () => {
		expect((await json("assets", "/asset-url")).url).toBe(
			"http://other.example/a.js",
		);
	});

	it("passes on method, range and the answer's status", async () => {
		const range = await call("assets", "/assets/video.mp4", {
			headers: { Range: "bytes=0-9", ...correlation },
		});
		expect(range).toMatchObject({ status: 206, headers: { "x-asset": "yes" } });
		expect(JSON.parse(range.body)).toMatchObject({
			url: "http://app.example/assets/video.mp4",
			headers: { range: "bytes=0-9", "x-request-id": "request" },
		});

		const head = await call("assets", "/assets/video.mp4", { method: "HEAD" });
		expect(head).toMatchObject({
			status: 200,
			headers: { "x-asset": "yes" },
			body: "",
		});
	});

	it("passes on conditional headers", async () => {
		expect(
			await call("assets", "/assets/app.js", {
				headers: { "If-None-Match": '"v1"' },
			}),
		).toMatchObject({ status: 304, headers: { etag: '"v1"' } });
	});
});
