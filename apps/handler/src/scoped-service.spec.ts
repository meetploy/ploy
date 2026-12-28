import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import {
	AI_TOKEN_TTL_MS,
	SERVICE_RUNTIME_CODE,
	SANDBOX_TOKEN_TTL_MS,
	verifyAIToken,
	verifySandboxToken,
} from "@meetploy/shared";

import {
	aiScopeCredential,
	fetchScopedService,
	MAX_SERVICE_DEPTH,
	acquireServiceCallSlot,
	isScopedPathAllowed,
	NEXTJS_SELF_HOST,
	nextjsCacheRuntimePath,
	nextjsSelfServiceProps,
	runtimeServiceScopes,
	scopeDeploymentRequest,
	serviceInvocationDepth,
	type DeploymentServiceProps,
	type ScopedServiceProps,
	type ScopedServiceTargets,
	sandboxScopeToken,
} from "./scoped-service.js";
import {
	generateWrapperCode,
	PloyAiTokenService,
	PloyDeploymentService,
	type WrapperConfig,
} from "./serve.js";

const config: WrapperConfig = {
	workerKey: "worker.js",
	projectId: "project",
	deploymentId: "deployment",
	organizationId: "org",
	hasAI: false,
	databaseBindings: [{ bindingName: "DB", databaseId: "db-1" }],
	queueBindings: [
		{ bindingName: "QUEUE", queueId: "queue-1", queueName: "orders" },
	],
	cacheBindings: [
		{ bindingName: "CACHE", cacheId: "cache-1", cacheName: "pages" },
	],
	stateBindings: [
		{ bindingName: "STATE", stateId: "state-1", stateName: "sessions" },
	],
	fsBindings: [{ bindingName: "FS", fsId: "fs-1", fsName: "uploads" }],
	workflowBindings: [
		{ bindingName: "WF", workflowId: "wf-1", workflowName: "signup" },
	],
	timerBindings: [
		{ bindingName: "TIMER", timerId: "timer-1", timerName: "tick" },
	],
	sandboxBindings: [],
	serviceBindings: [],
	authBinding: { databaseId: "auth-db" },
	emailBinding: { bindingName: "EMAIL" },
};

const scopes = runtimeServiceScopes({
	organizationId: config.organizationId,
	projectId: config.projectId,
	deploymentId: config.deploymentId,
	databaseIds: config.databaseBindings.map((b) => b.databaseId),
	brokerResources: [
		{ type: "queue", id: "queue-1", name: "orders" },
		{ type: "cache", id: "cache-1", name: "pages" },
		{ type: "state", id: "state-1", name: "sessions" },
		{ type: "fs", id: "fs-1", name: "uploads" },
		{ type: "workflow", id: "wf-1", name: "signup" },
		{ type: "timer", id: "timer-1", name: "tick" },
	],
	hasAuthBinding: true,
	hasEmailBinding: true,
	hasAssetsBinding: true,
});

function targets(): ScopedServiceTargets & {
	calls: { service: string; request: Request }[];
} {
	const calls: { service: string; request: Request }[] = [];
	const target = (service: string) => ({
		fetch: vi.fn(async (request: Request) => {
			calls.push({ service, request });
			return new Response("ok");
		}),
	});
	return {
		calls,
		db: target("db"),
		broker: target("broker"),
		internal: target("internal"),
		primary: target("primary"),
		sandbox: target("sandbox"),
	};
}

describe("runtime service scopes", () => {
	it("allows every platform URL the generated wrapper calls", () => {
		const source = generateWrapperCode(config);
		const urls = [
			...source.matchAll(/"http:\/\/(db|broker|internal)(\/runtime\/[^"]*)"/g),
		];
		expect(urls.length).toBeGreaterThanOrEqual(8);
		for (const [, service, path] of urls) {
			const props = scopes[service as "db" | "broker" | "internal"];
			expect(props, service).toBeDefined();
			if (path.includes("__runtime__")) {
				continue;
			}
			expect(isScopedPathAllowed(props!, path), path).toBe(true);
			expect(isScopedPathAllowed(props!, `${path}send`), path).toBe(
				service !== "db",
			);
		}
		expect(
			isScopedPathAllowed(
				scopes.broker!,
				"/runtime/org/project/deployment/workflow/wf-1/signup/complete",
			),
		).toBe(true);
	});

	it("rejects other databases and unscoped database routes", () => {
		const db = scopes.db!;
		expect(isScopedPathAllowed(db, "/runtime/org/db-1")).toBe(true);
		expect(isScopedPathAllowed(db, "/")).toBe(false);
		expect(isScopedPathAllowed(db, "/runtime/org/db-2")).toBe(false);
		expect(isScopedPathAllowed(db, "/runtime/other-org/db-1")).toBe(false);
		expect(isScopedPathAllowed(db, "/runtime/org/db-1/extra")).toBe(false);
		expect(isScopedPathAllowed(db, "/invalidate/db-1")).toBe(false);
		expect(isScopedPathAllowed(db, "/databases/db-1")).toBe(false);
	});

	it("rejects other broker resources and direct broker routes", () => {
		const broker = scopes.broker!;
		expect(
			isScopedPathAllowed(
				broker,
				"/runtime/org/project/deployment/state/state-1/sessions/get",
			),
		).toBe(true);
		for (const path of [
			"/state/get",
			"/cache/get",
			"/runtime/org/project/deployment/state/state-2/sessions/get",
			"/runtime/org/project/other/state/state-1/sessions/get",
			"/runtime/org/other/deployment/queue/queue-1/orders/send",
			"/runtime/org/project/deployment/state/state-1/sessionsx/get",
		]) {
			expect(isScopedPathAllowed(broker, path), path).toBe(false);
		}
	});

	it("limits auth to this deployment", () => {
		expect(
			isScopedPathAllowed(
				scopes.internal!,
				"/runtime/project/deployment/auth/signin",
			),
		).toBe(true);
		expect(
			isScopedPathAllowed(
				scopes.internal!,
				"/runtime/project/other/auth/signin",
			),
		).toBe(false);
		expect(isScopedPathAllowed(scopes.internal!, "/internal/deploy")).toBe(
			false,
		);
	});

	it("never relays trusted web analytics ingestion from customer code", () => {
		for (const path of [
			"/web-analytics/events",
			"/runtime/project/deployment/../../web-analytics/events",
			"/deployment-resolver/resolve",
		]) {
			expect(isScopedPathAllowed(scopes.internal!, path), path).toBe(false);
		}
	});

	it("limits email to this deployment alongside auth", () => {
		const internal = scopes.internal!;
		expect(
			isScopedPathAllowed(internal, "/runtime/project/deployment/email/send"),
		).toBe(true);
		expect(
			isScopedPathAllowed(internal, "/runtime/project/deployment/auth/signin"),
		).toBe(true);
		for (const path of [
			"/runtime/project/other/email/send",
			"/runtime/other/deployment/email/send",
			"/runtime/project/deployment/emailx/send",
			"/email/send",
		]) {
			expect(isScopedPathAllowed(internal, path), path).toBe(false);
		}
	});

	it("scopes internal to email alone when auth is not bound", () => {
		const { internal } = runtimeServiceScopes({
			organizationId: "org",
			projectId: "project",
			deploymentId: "deployment",
			databaseIds: [],
			brokerResources: [],
			hasAuthBinding: false,
			hasEmailBinding: true,
			hasAssetsBinding: false,
		});
		expect(internal).toEqual({
			service: "internal",
			prefixes: ["/runtime/project/deployment/email/"],
		});
	});

	it("injects the email binding only under its configured name", () => {
		const source = generateWrapperCode(config);
		expect(source).toContain(
			'import { initializeEmail, createInboundEmail } from "./__ploy_runtime/email-runtime.js";',
		);
		expect(source).toContain(
			'userEnv["EMAIL"] = initializeEmail(withDiagnosticContext(platformEnv.__ployInternal, request), "http://internal/runtime/project/deployment/email/");',
		);
		const receiveOnly = generateWrapperCode({
			...config,
			emailBinding: { bindingName: null },
		});
		expect(receiveOnly).not.toContain("initializeEmail(");
		expect(receiveOnly).toContain(
			'const inbound = await createInboundEmail(request, withDiagnosticContext(platformEnv.__ployInternal, request), "http://internal/runtime/project/deployment/email/");',
		);
	});

	it("delivers email triggers only on the trusted path and never to fetch", () => {
		const source = generateWrapperCode(config);
		expect(source).toContain(
			'if (trustedInternal && request.headers.get("X-Ploy-Email-Trigger") === "true") {',
		);
		expect(source).toContain("emailHandlerModule.email(inbound.message");

		const withoutEmail = generateWrapperCode({
			...config,
			emailBinding: undefined,
		});
		expect(withoutEmail).not.toContain("createInboundEmail");
		expect(withoutEmail).toContain('code: "no_email_handler"');
	});

	it("runs auth hooks only on the trusted path of a deployment with auth", () => {
		const source = generateWrapperCode(config);
		expect(source).toContain(
			'if (trustedInternal && request.headers.get("X-Ploy-Auth-Hook")) {',
		);
		expect(source).toContain(
			"return await __ployRunAuthHook(userWorkerModule, request, userEnv, ctx);",
		);
		expect(source.indexOf("__ployRunAuthHook(userWorkerModule")).toBeLessThan(
			source.indexOf("userWorkerModule.fetch("),
		);
		expect(
			generateWrapperCode({ ...config, handlersKey: "handlers.js" }),
		).toContain(
			"__ployRunAuthHook((ployHandlers && ployHandlers.auth ? ployHandlers : userWorkerModule)",
		);
		expect(
			generateWrapperCode({ ...config, authBinding: undefined }),
		).not.toContain("X-Ploy-Auth-Hook");
	});

	it("omits services the deployment does not bind", () => {
		expect(
			runtimeServiceScopes({
				organizationId: "org",
				projectId: "project",
				deploymentId: "deployment",
				databaseIds: [],
				brokerResources: [],
				hasAuthBinding: false,
				hasEmailBinding: false,
				hasAssetsBinding: false,
			}),
		).toEqual({});
	});
});

describe("fetchScopedService", () => {
	it("forwards in-scope requests to the pinned service", async () => {
		const t = targets();
		const response = await fetchScopedService(
			new Request("http://db/runtime/org/db-1", { method: "POST", body: "{}" }),
			t,
			scopes.db,
		);
		expect(response.status).toBe(200);
		expect(t.calls).toHaveLength(1);
		expect(t.calls[0]?.service).toBe("db");
	});

	it("drops edge headers from auth requests of worker code", async () => {
		const t = targets();
		await fetchScopedService(
			new Request("http://internal/runtime/project/deployment/auth/signin", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Client-Ip": "198.51.100.7",
					"X-Ploy-Auth-Transport": "browser",
				},
				body: "{}",
			}),
			t,
			scopes.internal,
		);
		const [{ request }] = t.calls;
		expect(request.headers.has("X-Ploy-Client-Ip")).toBe(false);
		expect(request.headers.has("X-Ploy-Auth-Transport")).toBe(false);
		expect(request.headers.get("Content-Type")).toBe("application/json");
		expect(await request.text()).toBe("{}");
	});

	it.each<[string, Partial<ScopedServiceProps>, Record<string, string>]>([
		["the binding", { requestLogs: "off" }, {}],
		["the request", {}, { "X-Ploy-Request-Logs": "off" }],
	])(
		"hides the request from the service if %s says so",
		async (_what, props, headers) => {
			const t = targets();
			await fetchScopedService(
				new Request("http://db/runtime/org/db-1", {
					method: "POST",
					body: "{}",
					headers: {
						"X-Request-Id": "request",
						"X-Ploy-Attempt-Id": "attempt",
						traceparent: "trace",
						...headers,
					},
				}),
				t,
				scopes.db && { ...scopes.db, ...props },
			);
			const sent = t.calls[0].request.headers;
			expect(sent.get("X-Ploy-Request-Logs")).toBe("off");
			for (const name of ["X-Request-Id", "X-Ploy-Attempt-Id", "traceparent"]) {
				expect(sent.has(name), name).toBe(false);
			}
		},
	);

	it("refuses out-of-scope requests without contacting any service", async () => {
		const t = targets();
		for (const url of [
			"http://db/",
			"http://db/runtime/org/victim",
			"http://db/runtime/org/db-1/../victim",
			"http://db/runtime/org/%2e%2e/victim",
		]) {
			const response = await fetchScopedService(
				new Request(url, {
					method: "POST",
					body: JSON.stringify({ databaseId: "victim" }),
				}),
				t,
				scopes.db,
			);
			expect(response.status, url).toBe(403);
		}
		const missing = await fetchScopedService(
			new Request("http://db/runtime/org/db-1"),
			t,
			undefined,
		);
		expect(missing.status).toBe(403);
		expect(t.calls).toHaveLength(0);
	});

	it("pins asset fetches to the deployment and strips trusted headers", async () => {
		const t = targets();
		await fetchScopedService(
			new Request("http://primary/logo.svg", {
				headers: {
					"X-Ploy-Host": "app.example",
					"X-Ploy-Asset-Fetch": "victim-deployment",
					"X-Ploy-Cron-Trigger": "true",
					"X-Ploy-Project-Id": "victim-project",
					"X-Ploy-Deployment-Id": "victim-deployment",
					Accept: "image/svg+xml",
				},
			}),
			t,
			scopes.primary,
		);
		const headers = t.calls[0].request.headers;
		expect(headers.get("X-Ploy-Asset-Fetch")).toBe("deployment");
		expect(headers.get("X-Ploy-Asset-Project")).toBe("project");
		expect(headers.get("X-Ploy-Host")).toBe("app.example");
		expect(headers.get("X-Ploy-Cron-Trigger")).toBeNull();
		expect(headers.get("X-Ploy-Project-Id")).toBeNull();
		expect(headers.get("X-Ploy-Deployment-Id")).toBeNull();
		expect(headers.get("Accept")).toBe("image/svg+xml");
	});
});

const serviceProps: DeploymentServiceProps = {
	bindingName: "API",
	targetProjectId: "target-project",
	targetDeploymentId: "target-deployment",
	targetHost: "api.ploy.dev",
	callerProjectId: "project",
	callerDeploymentId: "deployment",
	callerOrganizationId: "org",
};

describe("service bindings", () => {
	it("routes to the bound deployment and drops caller-controlled scope", () => {
		const scoped = scopeDeploymentRequest(
			new Request("https://caller.ploy.dev/users?dpl=caller-pin&q=1", {
				headers: {
					"X-Ploy-Trusted-Internal": "true",
					"X-Ploy-Project-Id": "victim-project",
					"X-Ploy-Deployment-Id": "victim-deployment",
					"X-Ploy-Service-Depth": "4",
					"x-deployment-id": "caller-pin",
					Accept: "application/json",
				},
			}),
			serviceProps,
			1,
			"0b6f4b52-8d1e-4d5f-9a39-0c6f6f5b7c11",
		);

		const url = new URL(scoped.url);
		expect(url.host).toBe("api.ploy.dev");
		expect(url.pathname).toBe("/users");
		expect(url.searchParams.get("dpl")).toBeNull();
		expect(url.searchParams.get("q")).toBe("1");
		expect(scoped.headers.get("X-Ploy-Project-Id")).toBe("target-project");
		expect(scoped.headers.get("X-Ploy-Deployment-Id")).toBe(
			"target-deployment",
		);
		expect(scoped.headers.get("X-Ploy-Host")).toBe("api.ploy.dev");
		expect(scoped.headers.get("X-Ploy-Trusted-Internal")).toBe("true");
		expect(scoped.headers.get("X-Ploy-Service-Depth")).toBe("2");
		expect(scoped.headers.get("X-Ploy-Service-Caller")).toBe("deployment");
		expect(scoped.headers.get("x-deployment-id")).toBeNull();
		expect(scoped.headers.get("X-Request-Id")).toBe(
			"0b6f4b52-8d1e-4d5f-9a39-0c6f6f5b7c11",
		);
		expect(scoped.headers.get("Accept")).toBe("application/json");
	});

	it("reads the chain depth only from a well-formed header", () => {
		expect(serviceInvocationDepth(new Request("http://app/"))).toBe(0);
		expect(
			serviceInvocationDepth(
				new Request("http://app/", {
					headers: { "X-Ploy-Service-Depth": "3" },
				}),
			),
		).toBe(3);
		expect(
			serviceInvocationDepth(
				new Request("http://app/", {
					headers: { "X-Ploy-Service-Depth": "not-a-number" },
				}),
			),
		).toBe(0);
	});

	it("exposes only the facade on the user env", () => {
		const wrapper = generateWrapperCode({
			...config,
			serviceBindings: [
				{
					bindingName: "API",
					targetProjectId: "target-project",
					targetDeploymentId: "target-deployment",
					targetHost: "api.ploy.dev",
				},
			],
		});

		expect(wrapper).toContain(
			'import { initializeService } from "./__ploy_runtime/service-runtime.js";',
		);
		expect(wrapper).toContain(
			'userEnv.API = initializeService(platformEnv.__ployService_API, "http://api.ploy.dev/", { context: { headers: request.headers } });',
		);
		expect(wrapper).not.toContain("userEnv.__ployService_API");
	});

	it("binds an unavailable binding to a 503 stand-in", () => {
		const wrapper = generateWrapperCode({
			...config,
			unavailableServiceBindings: ["API"],
		});

		expect(wrapper).toContain(
			'userEnv.API = initializeService(undefined, null, { name: "API" });',
		);
	});
});

describe("service binding runtime", () => {
	interface Facade {
		fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
	}
	const initializeService = runInNewContext(
		`${SERVICE_RUNTIME_CODE.replace("export function", "function")}\ninitializeService;`,
		{ Request, Headers, Response, URL, TypeError },
	) as (
		service: { fetch: (request: Request) => Promise<Response> } | undefined,
		baseUrl: string | null,
		options?: { context?: Request; name?: string },
	) => Facade;

	it("sends a fresh request that carries only the caller's trace context", async () => {
		const fetch = vi.fn((request: Request) =>
			Promise.resolve(new Response(request.url)),
		);
		const service = initializeService({ fetch }, "http://api.ploy.dev/", {
			context: new Request("https://app.ploy.dev/", {
				headers: { traceparent: "00-trace-span-01", "X-Request-Id": "parent" },
			}),
		});

		await service.fetch("/users", {
			headers: {
				"X-Request-Id": "forged",
				"X-Ploy-Attempt-Id": "forged",
				"X-Ploy-Host": "victim.ploy.dev",
				Accept: "application/json",
			},
		});

		const sent = fetch.mock.calls[0]?.[0];
		expect(sent?.url).toBe("http://api.ploy.dev/users");
		expect(Object.fromEntries(sent?.headers ?? [])).toEqual({
			accept: "application/json",
			traceparent: "00-trace-span-01",
		});
	});

	it("passes the calling invocation's chain depth on to the call", async () => {
		const fetch = vi.fn((request: Request) =>
			Promise.resolve(new Response(request.url)),
		);
		const call = async (headers: Record<string, string>) => {
			await initializeService({ fetch }, "http://api.ploy.dev/", {
				context: new Request("https://app.ploy.dev/", { headers }),
			}).fetch("/", { headers: { "X-Ploy-Service-Depth": "0" } });
			return fetch.mock.calls.at(-1)?.[0].headers.get("X-Ploy-Service-Depth");
		};

		expect(
			await call({
				"X-Ploy-Trusted-Internal": "true",
				"X-Ploy-Service-Depth": "3",
			}),
		).toBe("3");
		expect(await call({ "X-Ploy-Service-Depth": "3" })).toBeNull();
		expect(await call({})).toBeNull();
	});

	it("answers 503 for a binding without a target", async () => {
		const response = await initializeService(undefined, null, {
			name: "API",
		}).fetch("/users");

		expect(response.status).toBe(503);
		expect(await response.text()).toContain("Service binding API");
	});
});

describe("PloyDeploymentService", () => {
	const ctx = (props?: DeploymentServiceProps) =>
		({ exports: {}, props }) as unknown as Parameters<
			typeof PloyDeploymentService.fetch
		>[2];

	it("refuses a call without pinned props", async () => {
		const response = await PloyDeploymentService.fetch(
			new Request("http://api.ploy.dev/"),
			{} as never,
			ctx(),
		);
		expect(response.status).toBe(403);
	});

	it("breaks the chain at the depth limit", async () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		const response = await PloyDeploymentService.fetch(
			new Request("http://api.ploy.dev/", {
				headers: { "X-Ploy-Service-Depth": String(MAX_SERVICE_DEPTH) },
			}),
			{} as never,
			ctx(serviceProps),
		);
		expect(response.status).toBe(508);
		expect(info).toHaveBeenCalledWith({
			__ployServiceCall: expect.objectContaining({
				deploymentId: "target-deployment",
				callerDeploymentId: "deployment",
			}),
		});
		info.mockRestore();
	});
});

describe("acquireServiceCallSlot", () => {
	it("caps an organization's in-flight calls and frees a slot once", () => {
		const first = acquireServiceCallSlot("org-cap", 2);
		const second = acquireServiceCallSlot("org-cap", 2);
		expect(first).not.toBeNull();
		expect(second).not.toBeNull();
		expect(acquireServiceCallSlot("org-cap", 2)).toBeNull();
		expect(acquireServiceCallSlot("other-org", 2)).not.toBeNull();

		first?.();
		first?.();
		const third = acquireServiceCallSlot("org-cap", 2);
		expect(third).not.toBeNull();
		expect(acquireServiceCallSlot("org-cap", 2)).toBeNull();
		second?.();
		third?.();
	});
});

describe("sandbox bindings", () => {
	const sandboxScopes = runtimeServiceScopes({
		organizationId: "org",
		projectId: "project",
		deploymentId: "deployment",
		databaseIds: [],
		brokerResources: [],
		hasAuthBinding: false,
		hasEmailBinding: false,
		hasAssetsBinding: false,
		hasSandboxBindings: true,
	});

	it("keeps the scope token out of the loaded worker", () => {
		const wrapper = generateWrapperCode({
			...config,
			sandboxBindings: [{ bindingName: "Sandbox" }],
		});
		expect(wrapper).toContain(
			'userEnv.Sandbox = initializeSandbox("Sandbox", withDiagnosticContext(platformEnv.__ploySandbox, request), "http://sandbox/", { ...{"organizationId":"org","projectId":"project","deploymentId":"deployment"}, capabilities: __ploySandboxCapabilities });',
		);
		expect(wrapper).not.toMatch(/Bearer|eyJ/);
	});

	it("asks for the capabilities through the scoped service, not at load", async () => {
		const wrapper = generateWrapperCode({
			...config,
			sandboxBindings: [{ bindingName: "Sandbox" }, { bindingName: "Other" }],
		});
		expect(
			wrapper.match(/await sandboxCapabilities\(.*\)/g),
			"one question for all sandbox bindings",
		).toEqual([
			'await sandboxCapabilities(withDiagnosticContext(platformEnv.__ploySandbox, request), ctx, request.headers.get("X-Ploy-Cron-Trigger") === "true")',
		]);
		expect(wrapper).not.toContain("launchTtlSeconds");
		expect(generateWrapperCode(config)).not.toContain("sandboxCapabilities");

		const t = targets();
		const response = await fetchScopedService(
			new Request("http://sandbox/v1/sandboxes/capabilities"),
			t,
			sandboxScopes.sandbox,
		);
		expect(response.status).toBe(200);
		expect(t.calls[0]?.service).toBe("sandbox");
	});

	it("signs the pinned scope into every call and replaces a caller's token", async () => {
		const t = targets();
		const response = await fetchScopedService(
			new Request("http://sandbox/v1/sandboxes/agent-1/exec", {
				method: "POST",
				headers: { Authorization: "Bearer forged" },
				body: JSON.stringify({ scope: { projectId: "victim" } }),
			}),
			t,
			sandboxScopes.sandbox,
		);
		expect(response.status).toBe(200);
		const sent = t.calls[0];
		expect(sent?.service).toBe("sandbox");
		const token = sent?.request.headers
			.get("Authorization")
			?.replace("Bearer ", "");
		await expect(verifySandboxToken(token ?? "")).resolves.toMatchObject({
			organizationId: "org",
			projectId: "project",
			deploymentId: "deployment",
		});
		expect(await sent?.request.text()).toContain("victim");
	});

	it("refuses sandbox routes outside the runtime API", async () => {
		const t = targets();
		const response = await fetchScopedService(
			new Request("http://sandbox/internal/build", { method: "POST" }),
			t,
			sandboxScopes.sandbox,
		);
		expect(response.status).toBe(403);
		expect(t.calls).toHaveLength(0);
	});

	it("reuses a token for half its lifetime, then signs a fresh one", async () => {
		const scope = {
			organizationId: "org",
			projectId: "project",
			deploymentId: "cached",
		};
		const now = Date.now();
		const first = await sandboxScopeToken(scope, now);
		expect(
			await sandboxScopeToken(scope, now + SANDBOX_TOKEN_TTL_MS / 2 - 1),
		).toBe(first);
		const later = vi
			.spyOn(Date, "now")
			.mockReturnValue(now + SANDBOX_TOKEN_TTL_MS / 2);
		try {
			const refreshed = await sandboxScopeToken(
				scope,
				now + SANDBOX_TOKEN_TTL_MS / 2,
			);
			expect(refreshed).not.toBe(first);
		} finally {
			later.mockRestore();
		}
	});
});

describe("AI token service", () => {
	it("signs the pinned deployment and reuses the token for half its lifetime", async () => {
		const scope = { projectId: "project", deploymentId: "ai-cached" };
		const now = Date.now();
		const first = await aiScopeCredential(scope, now);
		expect(first.refreshAt).toBe(now + AI_TOKEN_TTL_MS / 2);
		await expect(verifyAIToken(first.token)).resolves.toMatchObject({
			typ: "ai",
			projectId: "project",
			deploymentId: "ai-cached",
		});
		expect(await aiScopeCredential(scope, now + AI_TOKEN_TTL_MS / 2 - 1)).toBe(
			first,
		);
		const later = vi
			.spyOn(Date, "now")
			.mockReturnValue(now + AI_TOKEN_TTL_MS / 2);
		try {
			const refreshed = await aiScopeCredential(
				scope,
				now + AI_TOKEN_TTL_MS / 2,
			);
			expect(refreshed.token).not.toBe(first.token);
		} finally {
			later.mockRestore();
		}
	});

	it("answers with a token for its props' deployment only", async () => {
		const call = (props: unknown) =>
			PloyAiTokenService.fetch(
				new Request("http://ai-token/", {
					headers: { "X-Ploy-Deployment-Id": "victim" },
				}),
				{} as never,
				{ props } as never,
			);
		const response = await call({
			aiTokenScope: { projectId: "project", deploymentId: "deployment" },
		});
		const { token } = (await response.json()) as { token: string };
		await expect(verifyAIToken(token)).resolves.toMatchObject({
			projectId: "project",
			deploymentId: "deployment",
		});
		expect((await call(undefined)).status).toBe(403);
	});
});

describe("Next.js ISR cache bindings", () => {
	const base = {
		organizationId: "org",
		projectId: "project",
		deploymentId: "deployment",
		databaseIds: [],
		brokerResources: [],
		hasAuthBinding: false,
		hasEmailBinding: false,
		hasAssetsBinding: false,
	};
	const isrScopes = runtimeServiceScopes({ ...base, nextjsCache: true });
	const ownPrefix = "/runtime/org/project/deployment/nextjs-cache/project/isr/";

	it("adds no cache loopback unless the deployment opted in", () => {
		expect(runtimeServiceScopes(base).nextjsCache).toBeUndefined();
		expect(
			runtimeServiceScopes({ ...base, nextjsCache: false }).nextjsCache,
		).toBeUndefined();
	});

	it("pins the cache loopback to the deployment's own broker prefix", () => {
		expect(nextjsCacheRuntimePath("org", "project", "deployment")).toBe(
			ownPrefix,
		);
		expect(isrScopes.nextjsCache).toEqual({
			service: "broker",
			prefixes: [ownPrefix],
		});
		// The ordinary broker scope never gains the cache prefix.
		expect(isrScopes.broker).toBeUndefined();
		const withQueue = runtimeServiceScopes({
			...base,
			nextjsCache: true,
			brokerResources: [{ type: "queue", id: "queue-1", name: "orders" }],
		});
		expect(isScopedPathAllowed(withQueue.broker!, `${ownPrefix}get`)).toBe(
			false,
		);
	});

	it("allows the wrapper's cache endpoint and nothing beyond it", () => {
		const source = generateWrapperCode({
			...config,
			nextjsCache: true,
		});
		const [, path] =
			/initializeNextjsCache\(.*?"http:\/\/broker(\/runtime\/[^"]*)"/.exec(
				source,
			) ?? [];
		expect(path).toBe(ownPrefix);
		const props = isrScopes.nextjsCache!;
		for (const action of ["get", "set", "delete", "tags/get", "lock"]) {
			expect(isScopedPathAllowed(props, `${path}${action}`)).toBe(true);
		}
		for (const forged of [
			"/runtime/org/other-project/deployment/nextjs-cache/other-project/isr/get",
			"/runtime/org/project/other-deployment/nextjs-cache/project/isr/get",
			"/runtime/org/project/deployment/nextjs-cache/other-project/isr/get",
			"/runtime/org/project/deployment/cache/cache-1/pages/get",
			"/runtime/org/project/deployment/nextjs-cache/project/isr",
		]) {
			expect(isScopedPathAllowed(props, forged), forged).toBe(false);
		}
	});

	it("refuses a forged cache path before it reaches the broker", async () => {
		const t = targets();
		for (const url of [
			"http://broker/runtime/org/other-project/deployment/nextjs-cache/other-project/isr/get",
			"http://broker/runtime/org/project/deployment/nextjs-cache/project/isr/../../../../other-project/deployment/nextjs-cache/other-project/isr/get",
			"http://broker/runtime/org/project/deployment/nextjs-cache/project/isr/%2e%2e/%2e%2e/%2e%2e/%2e%2e/other-project/deployment/nextjs-cache/other-project/isr/get",
		]) {
			const response = await fetchScopedService(
				new Request(url, { method: "POST", body: "{}" }),
				t,
				isrScopes.nextjsCache,
			);
			expect(response.status, url).toBe(403);
		}
		expect(t.calls).toHaveLength(0);

		const allowed = await fetchScopedService(
			new Request(`http://broker${ownPrefix}get`, {
				method: "POST",
				body: JSON.stringify({ key: "/", projectId: "other-project" }),
			}),
			t,
			isrScopes.nextjsCache,
		);
		expect(allowed.status).toBe(200);
		expect(t.calls[0]?.service).toBe("broker");
	});

	it("pins the self binding to the worker's own deployment", () => {
		const props = nextjsSelfServiceProps("org", "project", "deployment");
		expect(props).toEqual({
			bindingName: "__ployNextSelf",
			targetProjectId: "project",
			targetDeploymentId: "deployment",
			targetHost: NEXTJS_SELF_HOST,
			callerProjectId: "project",
			callerDeploymentId: "deployment",
			callerOrganizationId: "org",
		});
		const scoped = scopeDeploymentRequest(
			new Request("https://victim.example/pricing?dpl=other&x=1", {
				method: "HEAD",
				headers: {
					"X-Ploy-Project-Id": "other-project",
					"X-Ploy-Deployment-Id": "other-deployment",
					"X-Ploy-Host": "victim.example",
					"x-deployment-id": "other-deployment",
					"x-prerender-revalidate": "preview-id",
				},
			}),
			props,
			0,
			"request-id",
		);
		const url = new URL(scoped.url);
		expect(url.host).toBe(NEXTJS_SELF_HOST);
		expect(url.pathname).toBe("/pricing");
		expect(url.searchParams.get("dpl")).toBeNull();
		expect(url.searchParams.get("x")).toBe("1");
		expect(scoped.headers.get("X-Ploy-Project-Id")).toBe("project");
		expect(scoped.headers.get("X-Ploy-Deployment-Id")).toBe("deployment");
		expect(scoped.headers.get("X-Ploy-Host")).toBe(NEXTJS_SELF_HOST);
		expect(scoped.headers.get("x-deployment-id")).toBeNull();
		expect(scoped.headers.get("x-prerender-revalidate")).toBe("preview-id");
	});
});
