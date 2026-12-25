import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getPloyContext, initPloyForDev as initNextjs } from "@meetploy/nextjs";
import { generateWorkerWrapperCode } from "@meetploy/tools/build";

import { initPloyForDev as initCli } from "./nextjs-dev.js";
import {
	getEmulatorEmail,
	listEmulatorEmails,
} from "./services/email-service.js";
import { startMockServer, type MockServer } from "./services/mock-server.js";
import { initializeDatabases, type DatabaseManager } from "./utils/sqlite.js";

import type { AddressInfo } from "node:net";

/*
 * The local `PLOY_AUTH` bindings against the emulator's own Ploy Auth routes.
 * There is one per way to run an app locally, and each must answer like the
 * binding of a deployment.
 */

type AuthCall = (...args: unknown[]) => Promise<unknown>;
type AuthFacade = Record<string, AuthCall>;

const APP_ORIGIN = "http://localhost:8787";
const config = { auth: { binding: "AUTH_DB" } };
const password = "correct horse battery";
const globalKeys = [
	"__PLOY_DEV_INITIALIZED__",
	"__PLOY_DEV_CONTEXT__",
	Symbol.for("__ploy-context__"),
];

let projectDir: string;
let databases: DatabaseManager;
let server: MockServer;
let url: string;
let descriptors: (PropertyDescriptor | undefined)[];
const originalCwd = process.cwd();

beforeEach(async () => {
	projectDir = await mkdtemp(join(tmpdir(), "ploy-dev-auth-"));
	process.chdir(projectDir);
	await writeFile(
		join(projectDir, "ploy.yaml"),
		"kind: nextjs\nauth:\n  binding: AUTH_DB\n",
	);
	descriptors = globalKeys.map((key) =>
		Object.getOwnPropertyDescriptor(globalThis, key),
	);
	for (const key of globalKeys) {
		Reflect.deleteProperty(globalThis, key);
	}
	databases = initializeDatabases(projectDir);
	server = await startMockServer(databases, config, { port: 0 });
	url = `http://localhost:${server.port}`;
	vi.stubEnv("NODE_ENV", "development");
	vi.stubEnv("PLOY_MOCK_SERVER_URL", url);
});

afterEach(async () => {
	await server.close();
	databases.close();
	vi.unstubAllEnvs();
	for (const [index, key] of globalKeys.entries()) {
		const descriptor = descriptors[index];
		if (descriptor) {
			Object.defineProperty(globalThis, key, descriptor);
		} else {
			Reflect.deleteProperty(globalThis, key);
		}
	}
	process.chdir(originalCwd);
	await rm(projectDir, { recursive: true, force: true });
});

interface Wrapper {
	fetch: (request: Request, env: object, ctx: object) => Promise<Response>;
}

/** The module `ploy dev` wraps around a worker, with its imports removed. */
function devWrapper(
	userWorker: object,
	fetchImpl: typeof fetch = fetch,
): Wrapper {
	const source = generateWorkerWrapperCode(config, url)
		.split("\n")
		.filter((line) => !line.startsWith("import "))
		.join("\n")
		.replace("export default {", "exported.wrapper = {");
	const exported: { wrapper?: Wrapper } = {};
	runInNewContext(source, {
		exported,
		userWorker,
		fetch: fetchImpl,
		Request,
		Response,
		Headers,
		URL,
	});
	if (!exported.wrapper) {
		throw new Error("the wrapper has no default export");
	}
	return exported.wrapper;
}

async function workerBinding(): Promise<AuthFacade> {
	let auth: AuthFacade | undefined;
	const wrapper = devWrapper({
		fetch: (_request: Request, env: { PLOY_AUTH: AuthFacade }) => {
			auth = env.PLOY_AUTH;
			return new Response(null, { status: 204 });
		},
	});
	await wrapper.fetch(new Request(`${APP_ORIGIN}/account`), {}, {});
	if (!auth) {
		throw new Error("the wrapper did not call the worker");
	}
	return auth;
}

async function nextjsBinding(
	init: (options?: undefined) => Promise<void>,
): Promise<AuthFacade> {
	await init();
	return getPloyContext().env.PLOY_AUTH as AuthFacade;
}

function inbox(): string[] {
	return listEmulatorEmails(databases.emulatorDb).map(
		({ id }) => getEmulatorEmail(databases.emulatorDb, id)?.text ?? "",
	);
}

const adapters: [
	name: string,
	binding: () => Promise<AuthFacade>,
	authUrl: () => string,
][] = [
	["worker", workerBinding, () => `${APP_ORIGIN}/_ploy/auth`],
	["nextjs", () => nextjsBinding(initNextjs), () => `${url}/auth`],
	["nextjs (cli)", () => nextjsBinding(initCli), () => `${url}/auth`],
];

describe.each(adapters)("local %s binding", (_name, binding, authUrl) => {
	it("signs up without options and sends no email", async () => {
		const auth = await binding();
		expect(
			await auth.signup?.("old@example.com", password, { name: "Ada" }),
		).toMatchObject({
			user: { email: "old@example.com", metadata: { name: "Ada" } },
			emailVerificationRequired: true,
		});
		expect(inbox()).toEqual([]);
	});

	it("signs up for a visitor and sends the verification link", async () => {
		const auth = await binding();
		await auth.signup?.("a@example.com", password, undefined, {
			ip: "198.51.100.1",
		});
		expect(inbox()).toEqual([
			expect.stringContaining(`${authUrl()}/email/verify?token=`),
		]);
	});

	it("gives each visitor their own limit", async () => {
		const auth = await binding();
		const request = (n: number, ip?: string) =>
			auth.requestEmailCode?.(`v${n}@example.com`, { ip });
		for (let i = 0; i < 3; i++) {
			await expect(request(i, "198.51.100.1")).resolves.toBeUndefined();
		}
		await expect(request(3, "198.51.100.1")).rejects.toMatchObject({
			status: 429,
			code: "rate_limited",
		});
		await expect(request(4, "198.51.100.2")).resolves.toBeUndefined();
	});

	it("signs in with an email code", async () => {
		const auth = await binding();
		await auth.requestEmailCode?.("a@example.com");
		await vi.waitFor(() => expect(inbox()).toHaveLength(1));
		const code = /\b\d{6}\b/.exec(inbox()[0] ?? "")?.[0];
		const result = (await auth.verifyEmailCode?.("a@example.com", code)) as {
			session: { accessToken: string };
		};
		expect(await auth.getUser?.(result.session.accessToken)).toMatchObject({
			email: "a@example.com",
		});
	});

	it("resets a password, then signs in with it", async () => {
		const auth = await binding();
		await auth.signup?.("a@example.com", password);
		await auth.requestPasswordReset?.("a@example.com");
		await vi.waitFor(() => expect(inbox()).toHaveLength(1));
		const link = /http:\/\/\S+/.exec(inbox()[0] ?? "")?.[0] ?? "";
		expect(link).toContain(`${authUrl()}/reset-password?token=`);
		expect((await fetch(link.replace(authUrl(), `${url}/auth`))).status).toBe(
			200,
		);
		await expect(
			auth.resetPassword?.(
				new URL(link).searchParams.get("token"),
				"another long password",
			),
		).resolves.toBeUndefined();
		await expect(
			auth.signin?.("a@example.com", password),
		).rejects.toMatchObject({ status: 401, code: "invalid_credentials" });
		expect(
			await auth.signin?.("a@example.com", "another long password", {
				transport: "token",
			}),
		).toHaveProperty("session.accessToken");
	});
});

describe("the local /_ploy/auth proxy", () => {
	it("serves a worker's sign-in and sign-up at its own address", async () => {
		// Unlike workerd, Node wants to be told that a body may be a stream.
		const wrapper = devWrapper(
			{},
			async (input, init) =>
				await fetch(input, { ...init, duplex: "half" } as RequestInit),
		);
		const page = await wrapper.fetch(
			new Request(`${APP_ORIGIN}/_ploy/auth/sign-in`),
			{},
			{},
		);
		expect(page.status).toBe(200);
		const signup = await wrapper.fetch(
			new Request(`${APP_ORIGIN}/_ploy/auth/signup`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: APP_ORIGIN },
				body: JSON.stringify({ email: "a@example.com", password }),
			}),
			{},
			{},
		);
		expect(signup.status).toBe(200);
		expect(inbox()[0]).toContain(`${APP_ORIGIN}/_ploy/auth/email/verify?`);
	});

	it("marks every request it forwards as public", async () => {
		const forwarded: Headers[] = [];
		const wrapper = devWrapper({}, (_input, init) => {
			forwarded.push(new Headers(init?.headers));
			return Promise.resolve(Response.json({}));
		});
		for (const headers of [{}, { "X-Ploy-Auth-Transport": "binding" }]) {
			await wrapper.fetch(
				new Request(`${APP_ORIGIN}/_ploy/auth/signup`, {
					method: "POST",
					headers: { "Content-Type": "application/json", ...headers },
					body: "{}",
					duplex: "half",
				} as RequestInit),
				{},
				{},
			);
		}
		expect(
			forwarded.map((headers) => headers.get("X-Ploy-Auth-Transport")),
		).toEqual(["browser", "browser"]);
	});
});

/*
 * A Next.js app under `ploy dev`: next.config calls initPloyForDev() in the
 * process that serves the app, and the browser only knows the app's address.
 */
describe.each([
	["@meetploy/nextjs", initNextjs],
	["@meetploy/cli", initCli],
])("a Next.js app with %s", (_name, init) => {
	const stops: (() => Promise<void>)[] = [];

	afterEach(async () => {
		await Promise.all(stops.splice(0).map((stop) => stop()));
	});

	async function startApp(
		listener: RequestListener = (_req, res) => {
			res.writeHead(404).end("the app");
		},
	): Promise<string> {
		const app = createServer(listener);
		await new Promise<void>((resolve) => {
			app.listen(0, resolve);
		});
		stops.push(
			() =>
				new Promise((resolve) => {
					app.close(() => {
						resolve();
					});
					app.closeAllConnections();
				}),
		);
		return `http://localhost:${String((app.address() as AddressInfo).port)}`;
	}

	/** One browser: it sends its Origin and keeps cookies. */
	function browser(appUrl: string) {
		const jar = new Map<string, string>();
		return async (target: string, body?: object) => {
			const response = await fetch(new URL(target, appUrl), {
				method: body ? "POST" : "GET",
				redirect: "manual",
				headers: {
					Cookie: [...jar].map((pair) => pair.join("=")).join("; "),
					...(body
						? { Origin: appUrl, "Content-Type": "application/json" }
						: {}),
				},
				body: body && JSON.stringify(body),
			});
			for (const cookie of response.headers.getSetCookie()) {
				const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
				if (name && value) {
					jar.set(name, value);
				} else if (name) {
					jar.delete(name);
				}
			}
			return response;
		};
	}

	/** Sends the path as it is; fetch would resolve the dots itself. */
	async function rawStatus(appUrl: string, path: string): Promise<string> {
		return await new Promise((resolve, reject) => {
			const { hostname, port } = new URL(appUrl);
			request({ hostname, port, path }, (response) => {
				let text = "";
				response.on("data", (chunk) => (text += String(chunk)));
				response.on("end", () => {
					resolve(`${String(response.statusCode)} ${text}`);
				});
			})
				.on("error", reject)
				.end();
		});
	}

	it("signs up, in and out at the address the developer opened", async () => {
		const appUrl = await startApp();
		await init();
		const visit = browser(appUrl);
		const account = { email: "a@example.com", password };

		const page = await visit("/_ploy/auth/sign-in?redirectTo=/account");
		expect(page.status).toBe(200);
		expect(page.headers.get("Content-Type")).toContain("text/html");
		const signup = await visit("/_ploy/auth/signup", account);
		expect(await signup.json()).toMatchObject({
			emailVerificationRequired: true,
		});

		const link = /http:\/\/\S+/.exec(inbox()[0] ?? "")?.[0] ?? "";
		expect(link).toContain(`${appUrl}/_ploy/auth/email/verify?token=`);
		const verified = await visit(link);
		expect(verified.status).toBe(302);
		expect(new URL(verified.headers.get("Location") ?? "", appUrl).origin).toBe(
			appUrl,
		);
		expect((await visit("/_ploy/auth/me")).status).toBe(200);

		expect((await visit("/_ploy/auth/signout", {})).status).toBe(200);
		expect((await visit("/_ploy/auth/me")).status).toBe(401);
		expect((await visit("/_ploy/auth/signin", account)).status).toBe(200);
		expect((await visit("/_ploy/auth/me")).status).toBe(200);
	});

	it("leaves every other path to the app", async () => {
		const appUrl = await startApp();
		await init();
		for (const path of ["/", "/_ploy/other", "/_ploy/authors", "/db"]) {
			expect(await rawStatus(appUrl, path)).toBe("404 the app");
		}
		// The emulator's own routes, such as its SQL endpoint, stay out of reach.
		for (const path of [
			"/_ploy/auth/../../health",
			"/_ploy/auth/%2e%2e/health",
			"/_ploy/auth/..\\health",
		]) {
			expect(await rawStatus(appUrl, path)).toBe("404 the app");
		}
	});

	it("reads the file that ploy dev -c names", async () => {
		await writeFile(join(projectDir, "ploy.yaml"), "kind: nextjs\n");
		await writeFile(
			join(projectDir, "ploy.preview.yaml"),
			"extends: ./ploy.yaml\nauth: { binding: AUTH_DB }\n",
		);
		vi.stubEnv("PLOY_CONFIG", join(projectDir, "ploy.preview.yaml"));
		await init();
		expect(getPloyContext().env).toHaveProperty("PLOY_AUTH");
	});

	it("does not take a browser for the binding", async () => {
		const appUrl = await startApp();
		await init();
		const response = await fetch(`${appUrl}/_ploy/auth/users/delete`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Ploy-Auth-Transport": "binding",
			},
			body: JSON.stringify({ userId: "x" }),
		});
		expect([401, 403, 404]).toContain(response.status);
	});

	it("points the binding's email links to the address of the request", async () => {
		const appUrl = await startApp((_req, res) => {
			const auth = getPloyContext().env.PLOY_AUTH as AuthFacade;
			void auth.requestEmailCode?.("a@example.com").then(() => res.end());
		});
		await init();
		await fetch(`${appUrl}/api/code`);
		await vi.waitFor(() => expect(inbox()).toHaveLength(1));
		expect(inbox()[0]).toContain(`${appUrl}/_ploy/auth/magic-link/verify?`);
	});

	it("says so when the emulator is not running", async () => {
		const appUrl = await startApp();
		vi.stubEnv("PLOY_MOCK_SERVER_URL", "http://localhost:1");
		await init();
		const response = await fetch(`${appUrl}/_ploy/auth/config`);
		expect(response.status).toBe(502);
		expect(await response.json()).toMatchObject({
			code: "auth_unavailable",
			message: expect.stringContaining("ploy dev") as string,
		});
	});

	describe("auth hooks", () => {
		async function startWithHooks(): Promise<string> {
			const appUrl = await startApp();
			await server.close();
			server = await startMockServer(databases, config, {
				port: 0,
				cronWorkerUrl: `${appUrl}/ploy-handler`,
			});
			vi.stubEnv(
				"PLOY_MOCK_SERVER_URL",
				`http://localhost:${String(server.port)}`,
			);
			return appUrl;
		}

		it("signs up without any hooks or handler route", async () => {
			const appUrl = await startWithHooks();
			await init();
			const response = await browser(appUrl)("/_ploy/auth/signup", {
				email: "a@example.com",
				password,
			});
			expect(response.status).toBe(200);
		});

		it("runs the hooks exported from ploy.js", async () => {
			await writeFile(
				join(projectDir, "ploy.js"),
				`export default { auth: { beforeSignUp: ({ email }) =>
					email === "no@example.com" ? { allow: false, message: "Not you" } : undefined } };`,
			);
			const appUrl = await startWithHooks();
			await init();
			const signUp = async (email: string) =>
				await browser(appUrl)("/_ploy/auth/signup", { email, password });
			const refused = await signUp("no@example.com");
			expect(refused.status).toBe(403);
			expect(await refused.json()).toMatchObject({ message: "Not you" });
			expect((await signUp("yes@example.com")).status).toBe(200);
		});

		it("does not skip hooks it cannot load", async () => {
			await writeFile(
				join(projectDir, "ploy.js"),
				`import "./missing.js"; export const auth = { beforeSignUp: () => false };`,
			);
			const appUrl = await startWithHooks();
			await init();
			const response = await browser(appUrl)("/_ploy/auth/signup", {
				email: "a@example.com",
				password,
			});
			expect(response.status).toBe(503);
		});

		it.each([
			"app/ploy-handler/[[...path]]/route.ts",
			"src/app/(ploy)/ploy-handler/route.js",
			"pages/ploy-handler.ts",
		])("leaves them to the app's own %s", async (route) => {
			await mkdir(dirname(join(projectDir, route)), { recursive: true });
			await writeFile(join(projectDir, route), "");
			const calls: string[] = [];
			const appUrl = await startApp((req, res) => {
				calls.push(
					`${String(req.url)} ${String(req.headers["x-ploy-auth-hook"])}`,
				);
				res.end(JSON.stringify({ success: true, result: false }));
			});
			await server.close();
			server = await startMockServer(databases, config, {
				port: 0,
				cronWorkerUrl: `${appUrl}/ploy-handler`,
			});
			vi.stubEnv(
				"PLOY_MOCK_SERVER_URL",
				`http://localhost:${String(server.port)}`,
			);
			await init();
			const response = await browser(appUrl)("/_ploy/auth/signup", {
				email: "a@example.com",
				password,
			});
			expect(response.status).toBe(403);
			expect(calls).toEqual(["/ploy-handler beforeSignUp"]);
		});
	});
});

it("leaves everything for local development out of a production bundle", async () => {
	const bundle = async (nodeEnv: string) => {
		const { metafile } = await build({
			entryPoints: [
				fileURLToPath(new URL("../../nextjs/src/index.ts", import.meta.url)),
			],
			bundle: true,
			format: "esm",
			platform: "node",
			outdir: projectDir,
			write: false,
			metafile: true,
			splitting: true,
			define: { "process.env.NODE_ENV": JSON.stringify(nodeEnv) },
		});
		// Inputs that nothing imports any more keep no bytes in the output.
		return Object.values(metafile.outputs)
			.flatMap(({ inputs }) => Object.entries(inputs))
			.filter(([, { bytesInOutput }]) => bytesInOutput > 0)
			.map(([path]) => path);
	};
	const devOnly = /dev-auth|ploy-config-(?:file|extends)|\/yaml\//;
	expect((await bundle("development")).some((path) => devOnly.test(path))).toBe(
		true,
	);
	expect(
		(await bundle("production")).filter((path) => devOnly.test(path)),
	).toEqual([]);
});
