import { afterEach, describe, expect, it, vi } from "vitest";

import publicIngress from "./public-ingress.js";
import { fetchScopedService, runtimeServiceScopes } from "./scoped-service.js";
import handler, { PloyPreflightService } from "./serve.js";

import type { ScopedServiceTargets } from "./scoped-service.js";

/*
 * Ploy Auth limits session checks from an app's server code per session and
 * all others per client address. The two are told apart by the marker the
 * public `/_ploy/auth/*` proxy sets on every request it forwards.
 */

const TRANSPORT = "X-Ploy-Auth-Transport";

const deployment = {
	projectId: "project",
	organizationId: "org",
	deploymentId: "deployment",
	projectKind: "dynamic",
	authBinding: { databaseId: "auth-db" },
};

interface AuthFacade {
	getUser: (token: string) => Promise<unknown>;
	verifyToken: (token: string) => Promise<boolean>;
}

interface AuthRuntime {
	initializeAuth: (
		service: { fetch: typeof fetch },
		endpoint: string,
	) => AuthFacade;
}

/** The auth runtime module the handler hands to a worker it loads. */
async function loadAuthRuntime(): Promise<AuthRuntime> {
	let config: { modules: Record<string, { js?: string }> } | undefined;
	await PloyPreflightService.fetch(
		new Request("http://handler-preflight/preflight", {
			method: "POST",
			body: JSON.stringify({
				projectId: deployment.projectId,
				deploymentId: deployment.deploymentId,
			}),
		}),
		{
			loader: {
				get: (_id: string | null, load: () => Promise<typeof config>) => ({
					getEntrypoint: () => ({
						fetch: async () => {
							config = await load();
							return new Response(null, { status: 204 });
						},
					}),
				}),
			},
			internal: { fetch: async () => Response.json(deployment) },
			s3: {
				fetch: async (url: string | Request) =>
					String(url).endsWith("/sites/project/deployment/index.js")
						? new Response("export default {};")
						: new Response("<Error><Code>NoSuchKey</Code></Error>", {
								status: 404,
							}),
			},
			S3_BUCKET: "ploy",
			S3_ENDPOINT: "http://s3.local",
			S3_REGION: "us-east-1",
			S3_ACCESS_KEY_ID: "key",
			S3_SECRET_ACCESS_KEY: "secret",
		} as never,
		{ exports: { PloyScopedService: vi.fn() } } as never,
	);
	const source = config?.modules["__ploy_runtime/auth-runtime.js"]?.js;
	if (!source) {
		throw new Error("handler did not inject the auth runtime");
	}
	return (await import(
		/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(source)}`
	)) as AuthRuntime;
}

/** `PLOY_AUTH` as a loaded worker holds it, in front of `respond`. */
async function authBinding(respond: (request: Request) => Promise<Response>) {
	const scope = runtimeServiceScopes({
		organizationId: deployment.organizationId,
		projectId: deployment.projectId,
		deploymentId: deployment.deploymentId,
		databaseIds: [],
		brokerResources: [],
		hasAuthBinding: true,
		hasEmailBinding: false,
		hasAssetsBinding: false,
	}).internal;
	const targets = {
		internal: { fetch: respond },
	} as unknown as ScopedServiceTargets;
	const { initializeAuth } = await loadAuthRuntime();
	return initializeAuth(
		{
			fetch: (input, init) =>
				fetchScopedService(new Request(input, init), targets, scope),
		},
		"http://internal/runtime/project/deployment/auth/",
	);
}

/** What Ploy Auth receives for a public request to `/_ploy/auth/me`. */
async function proxiedHeaders(headers: Record<string, string>) {
	const internal = vi.fn(async (_input: string, _init?: RequestInit) =>
		Response.json({}),
	);
	const env = {
		PLOY_CLIENT_IP_HEADER: "X-Ploy-Client-IP",
		internal: { fetch: internal },
		memoryCache: {
			read: vi.fn().mockResolvedValue({ manifest: null, deployment }),
		},
	};
	const response = await publicIngress.fetch(
		new Request("https://app.example.com/_ploy/auth/me", { headers }),
		{
			PLOY_CLIENT_IP_HEADER: "X-Ploy-Client-IP",
			core: {
				fetch: (request) =>
					handler.fetch(
						request,
						env as never,
						{ waitUntil: () => {}, passThroughOnException: () => {} } as never,
					),
			},
		},
	);
	expect(response.status).toBe(200);
	const call = internal.mock.calls.find(([url]) =>
		url.endsWith("/runtime/project/deployment/auth/me"),
	);
	if (!call) {
		throw new Error("handler did not proxy the request to Ploy Auth");
	}
	return new Headers(call[1]?.headers);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("telling session checks through the binding from public ones", () => {
	it.each([
		["no marker", {}],
		["another marker", { [TRANSPORT]: "worker" }],
		["an empty marker", { [TRANSPORT]: "" }],
		["the headers of a binding call", { "Content-Type": "application/json" }],
	])("marks a public request sent with %s", async (_name, headers) => {
		const received = await proxiedHeaders({
			Authorization: "Bearer token",
			"X-Ploy-Client-IP": "198.51.100.7",
			...headers,
		});
		expect(received.get(TRANSPORT)).toBe("browser");
		expect(received.get("X-Ploy-Client-Ip")).toBe("198.51.100.7");
	});

	it("sends only the token with a check through the binding", async () => {
		const received: Request[] = [];
		const auth = await authBinding(async (request) => {
			received.push(request);
			return Response.json({ user: { id: "user" } });
		});
		await expect(auth.getUser("token")).resolves.toEqual({ id: "user" });
		await expect(auth.verifyToken("token")).resolves.toBe(true);
		for (const request of received) {
			expect(Object.fromEntries(request.headers)).toEqual({
				authorization: "Bearer token",
				"content-type": "application/json",
			});
		}
		expect(received).toHaveLength(2);
	});
});

describe("what a worker sees when a session check fails", () => {
	const json = (status: number, code?: string) => async () =>
		Response.json({ message: "message", code }, { status });

	it("returns null from getUser without a session", async () => {
		const auth = await authBinding(json(401, "unauthorized"));
		await expect(auth.getUser("token")).resolves.toBeNull();
		await expect(auth.verifyToken("token")).resolves.toBe(false);
	});

	it.each([
		["over the limit", json(429, "rate_limited"), 429, "rate_limited"],
		["on a server error", json(500), 500, undefined],
		[
			"when the service is unreachable",
			() => Promise.reject(new Error("offline")),
			503,
			undefined,
		],
	])(
		"throws from getUser %s, with the status",
		async (_name, respond, status, code) => {
			const auth = await authBinding(respond);
			const error = await auth.getUser("token").catch((e: unknown) => e);
			expect(error).toBeInstanceOf(Error);
			expect(error).toMatchObject({ status, ...(code ? { code } : {}) });
			await expect(auth.verifyToken("token")).resolves.toBe(false);
		},
	);
});
