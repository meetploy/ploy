import { describe, expect, it, vi } from "vitest";

import {
	fetchScopedService,
	isScopedPathAllowed,
	runtimeServiceScopes,
	type ScopedServiceTargets,
} from "./scoped-service.js";
import { generateWrapperCode, type WrapperConfig } from "./serve.js";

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
	authBinding: { databaseId: "auth-db" },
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

	it("omits services the deployment does not bind", () => {
		expect(
			runtimeServiceScopes({
				organizationId: "org",
				projectId: "project",
				deploymentId: "deployment",
				databaseIds: [],
				brokerResources: [],
				hasAuthBinding: false,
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
		expect(headers.get("X-Ploy-Host")).toBe("app.example");
		expect(headers.get("X-Ploy-Cron-Trigger")).toBeNull();
		expect(headers.get("X-Ploy-Project-Id")).toBeNull();
		expect(headers.get("X-Ploy-Deployment-Id")).toBeNull();
		expect(headers.get("Accept")).toBe("image/svg+xml");
	});
});
