import { expect, vi } from "vitest";

import publicIngress from "./public-ingress.js";
import { fetchScopedService, runtimeServiceScopes } from "./scoped-service.js";
import handler, { PloyPreflightService } from "./serve.js";

import type { ScopedServiceTargets } from "./scoped-service.js";

const deployment = {
	projectId: "project",
	organizationId: "org",
	deploymentId: "deployment",
	projectKind: "dynamic",
	authBinding: { databaseId: "auth-db" },
};

type AuthCall = (...args: unknown[]) => Promise<unknown>;

/** The methods of `PLOY_AUTH`, untyped so older calls can be made too. */
type AuthFacade = Record<string, AuthCall>;

interface AuthRuntime {
	initializeAuth: (
		service: { fetch: typeof fetch },
		endpoint: string,
		publicOrigin?: string,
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
export async function authBinding(
	respond: (request: Request) => Promise<Response>,
	publicOrigin?: string,
): Promise<AuthFacade> {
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
		publicOrigin,
	);
}

/** What Ploy Auth receives for a public request to `/_ploy/auth{path}`. */
export async function proxiedRequest(
	path: string,
	init: RequestInit,
): Promise<{ headers: Headers; body: string }> {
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
		new Request(`https://app.example.com/_ploy/auth${path}`, init),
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
		url.endsWith(`/runtime/project/deployment/auth${path}`),
	);
	if (!call) {
		throw new Error("handler did not proxy the request to Ploy Auth");
	}
	return {
		headers: new Headers(call[1]?.headers),
		body: call[1]?.body ? await new Response(call[1].body).text() : "",
	};
}
