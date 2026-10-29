import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getPloyContext } from "./context.js";
import { initPloyForDev } from "./dev.js";

import type { EmailBinding, StateBinding } from "@meetploy/types";

describe("initPloyForDev state bindings", () => {
	const ployContextKey = "__PLOY_DEV_CONTEXT__";
	const ployInitializedKey = "__PLOY_DEV_INITIALIZED__";
	const ployContextSymbol = Symbol.for("__ploy-context__");
	const nextRequestContextSymbol = Symbol.for("@next/request-context");
	const originalFetch = globalThis.fetch;
	const originalNodeEnv = process.env.NODE_ENV;
	const originalMockServerUrl = process.env.PLOY_MOCK_SERVER_URL;
	const originalContext = (globalThis as Record<string, unknown>)[
		ployContextKey
	];
	const originalInitialized = (globalThis as Record<string, unknown>)[
		ployInitializedKey
	];
	const originalNextRequestContext = (globalThis as Record<symbol, unknown>)[
		nextRequestContextSymbol
	];
	const originalCwd = process.cwd();
	let scratchDir: string;

	beforeEach(async () => {
		// initPloyForDev reads ploy.yaml and the dotenv files from the working
		// directory. Run from an empty one so the repo's own .env — which holds
		// this platform's credentials — never bleeds into a test's expectations.
		scratchDir = await mkdtemp(join(tmpdir(), "ploy-nextjs-cwd-"));
		process.chdir(scratchDir);

		Reflect.deleteProperty(
			globalThis as Record<string, unknown>,
			ployContextKey,
		);
		Reflect.deleteProperty(
			globalThis as Record<string, unknown>,
			ployInitializedKey,
		);
		Reflect.deleteProperty(
			globalThis as Record<symbol, unknown>,
			ployContextSymbol,
		);
		Reflect.deleteProperty(
			globalThis as Record<symbol, unknown>,
			nextRequestContextSymbol,
		);
		process.env.NODE_ENV = "development";
		process.env.PLOY_MOCK_SERVER_URL = "https://mock";
	});

	afterEach(async () => {
		process.chdir(originalCwd);
		await rm(scratchDir, { recursive: true, force: true });

		globalThis.fetch = originalFetch;
		if (originalNodeEnv === undefined) {
			delete process.env.NODE_ENV;
		} else {
			process.env.NODE_ENV = originalNodeEnv;
		}
		if (originalMockServerUrl === undefined) {
			delete process.env.PLOY_MOCK_SERVER_URL;
		} else {
			process.env.PLOY_MOCK_SERVER_URL = originalMockServerUrl;
		}

		if (originalContext === undefined) {
			Reflect.deleteProperty(
				globalThis as Record<string, unknown>,
				ployContextKey,
			);
		} else {
			(globalThis as Record<string, unknown>)[ployContextKey] = originalContext;
		}

		if (originalInitialized === undefined) {
			Reflect.deleteProperty(
				globalThis as Record<string, unknown>,
				ployInitializedKey,
			);
		} else {
			(globalThis as Record<string, unknown>)[ployInitializedKey] =
				originalInitialized;
		}
		Reflect.deleteProperty(
			globalThis as Record<symbol, unknown>,
			ployContextSymbol,
		);
		if (originalNextRequestContext === undefined) {
			Reflect.deleteProperty(
				globalThis as Record<symbol, unknown>,
				nextRequestContextSymbol,
			);
		} else {
			(globalThis as Record<symbol, unknown>)[nextRequestContextSymbol] =
				originalNextRequestContext;
		}
	});

	it("injects KV-compatible state bindings in local Next.js dev", async () => {
		const store = new Map<
			string,
			{ value: string; encoding: string; metadata: unknown | null }
		>();

		globalThis.fetch = (input, init) => {
			const url = typeof input === "string" ? input : input.toString();
			const rawBody = typeof init?.body === "string" ? init.body : "";
			const body = rawBody
				? (JSON.parse(rawBody) as {
						key?: string;
						value?: string;
						encoding?: string;
						metadata?: unknown;
					})
				: {};

			if (url.endsWith("/state/set")) {
				store.set(String(body.key), {
					value: String(body.value),
					encoding: String(body.encoding ?? "text"),
					metadata: body.metadata ?? null,
				});
				return Promise.resolve(new Response(JSON.stringify({ success: true })));
			}

			if (url.endsWith("/state/get")) {
				const entry = store.get(String(body.key));
				return Promise.resolve(
					new Response(
						JSON.stringify({
							value: entry?.value ?? null,
							encoding: entry?.encoding ?? "text",
						}),
					),
				);
			}

			if (url.endsWith("/state/get-with-metadata")) {
				const entry = store.get(String(body.key));
				return Promise.resolve(
					new Response(
						JSON.stringify({
							value: entry?.value ?? null,
							encoding: entry?.encoding ?? "text",
							metadata: entry?.metadata ?? null,
						}),
					),
				);
			}

			if (url.endsWith("/state/list")) {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							keys: Array.from(store.keys()).map((name) => ({ name })),
							list_complete: true,
						}),
					),
				);
			}

			if (url.endsWith("/state/delete")) {
				store.delete(String(body.key));
				return Promise.resolve(new Response(JSON.stringify({ success: true })));
			}

			if (url.endsWith("/state/update")) {
				return Promise.resolve(new Response(JSON.stringify({ success: true })));
			}

			throw new Error(`Unexpected fetch to ${url}`);
		};

		await initPloyForDev({
			bindings: {
				state: {
					STATE: "default",
				},
			},
		});

		const { env } = getPloyContext() as {
			env: { STATE: StateBinding<{ version: number }> };
		};
		await env.STATE.put("settings", JSON.stringify({ theme: "dark" }), {
			metadata: { version: 1 },
		});

		const value = await env.STATE.get<{ theme: string }>("settings", "json");
		expect(value).toEqual({ theme: "dark" });

		const withMetadata = await env.STATE.getWithMetadata<{ theme: string }>(
			"settings",
			{ type: "json" },
		);
		expect(withMetadata).toEqual({
			value: { theme: "dark" },
			metadata: { version: 1 },
		});

		const listed = await env.STATE.list();
		expect(listed.keys).toEqual([{ name: "settings" }]);
	});

	it("mirrors the project's .env onto env.vars", async () => {
		const projectDir = await mkdtemp(join(tmpdir(), "ploy-nextjs-env-"));
		const originalCwd = process.cwd();

		try {
			await writeFile(
				join(projectDir, "ploy.yaml"),
				["kind: nextjs", "db:", "  DB: default", ""].join("\n"),
			);
			await writeFile(
				join(projectDir, ".env"),
				["APP_NAME=nextjs-db-test", "CUSTOM_GREETING=hello-from-ploy", ""].join(
					"\n",
				),
			);

			process.chdir(projectDir);
			await initPloyForDev();

			const { env } = getPloyContext() as {
				env: { vars?: Record<string, string> };
			};
			// Nothing is declared anywhere; every .env entry shows up, matching a
			// deployment that receives every variable from the project settings.
			expect(env.vars).toEqual({
				APP_NAME: "nextjs-db-test",
				CUSTOM_GREETING: "hello-from-ploy",
			});
		} finally {
			process.chdir(originalCwd);
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	it("leaves env.vars empty when the project has no .env", async () => {
		const projectDir = await mkdtemp(join(tmpdir(), "ploy-nextjs-noenv-"));
		const originalCwd = process.cwd();

		try {
			await writeFile(
				join(projectDir, "ploy.yaml"),
				["kind: nextjs", "db:", "  DB: default", ""].join("\n"),
			);

			process.chdir(projectDir);
			await initPloyForDev();

			const { env } = getPloyContext() as {
				env: { vars?: Record<string, string> };
			};
			// Always an object, never undefined — the generated types declare
			// `vars` unconditionally.
			expect(env.vars).toEqual({});
		} finally {
			process.chdir(originalCwd);
			await rm(projectDir, { recursive: true, force: true });
		}
	});

	it("injects the email binding, which sends through the emulator", async () => {
		await writeFile(
			join(scratchDir, "ploy.yaml"),
			[
				"kind: nextjs",
				"email:",
				"  binding: EMAIL",
				'  from: "hello@acme.ploy.email"',
				"",
			].join("\n"),
		);
		const sent: { url: string; body: unknown }[] = [];
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			const body: unknown = JSON.parse(String(init.body));
			sent.push({ url, body });
			return (body as { to: string }).to === "blocked@example.com"
				? Response.json(
						{ code: "recipient_suppressed", message: "Suppressed" },
						{ status: 400 },
					)
				: Response.json({ id: "email_1", messageId: "<email_1@localhost>" });
		}) as typeof fetch;

		await initPloyForDev();
		const { env } = getPloyContext() as { env: { EMAIL: EmailBinding } };

		expect(
			await env.EMAIL.send({
				to: "jane@example.com",
				subject: "Hi",
				text: "x",
			}),
		).toEqual({ id: "email_1", messageId: "<email_1@localhost>" });
		expect(sent[0].url).toBe("https://mock/email/send");
		await expect(
			env.EMAIL.send({ to: "blocked@example.com", subject: "Hi", text: "x" }),
		).rejects.toMatchObject({
			name: "EmailError",
			code: "recipient_suppressed",
			status: 400,
		});
	});

	it("reuses the active Next.js request context waitUntil hook", async () => {
		const waitUntil = vi.fn();
		(globalThis as Record<symbol, unknown>)[nextRequestContextSymbol] = {
			get: () => ({ waitUntil }),
		};

		globalThis.fetch = () => {
			throw new Error("Unexpected fetch");
		};

		await initPloyForDev({
			bindings: {},
		});

		const { ctx } = getPloyContext();
		expect(ctx).toBeDefined();

		const promise = Promise.resolve();
		ctx?.waitUntil(promise);

		expect(waitUntil).toHaveBeenCalledOnce();
		expect(waitUntil).toHaveBeenCalledWith(promise);
	});
});
