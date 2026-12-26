import { webcrypto } from "node:crypto";
import { runInNewContext } from "node:vm";

import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";

import internalIngress from "./internal-ingress.js";
import publicIngress from "./public-ingress.js";
import { generateWrapperCode, type WrapperConfig } from "./serve.js";

function scheduledFixture() {
	const config: WrapperConfig = {
		workerKey: "worker.js",
		organizationId: "actual-org",
		projectId: "actual-project",
		deploymentId: "actual-deployment",
		hasAI: false,
		databaseBindings: [{ bindingName: "DB", databaseId: "actual-db" }],
		cacheBindings: [
			{
				bindingName: "CACHE",
				cacheId: "actual-cache",
				cacheName: "actual-cache-name",
			},
		],
		queueBindings: [],
		stateBindings: [],
		fsBindings: [],
		workflowBindings: [],
		timerBindings: [],
		sandboxBindings: [],
		serviceBindings: [],
	};
	const scheduled = vi.fn().mockResolvedValue(undefined);
	const fetch = vi.fn().mockResolvedValue(new Response("ordinary"));
	const database = vi.fn((_service: unknown, endpoint: string) => ({
		endpoint,
	}));
	const cache = vi.fn((_service: unknown, endpoint: string) => ({ endpoint }));
	const source = generateWrapperCode(config)
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("import "))
		.join("\n")
		.replace("export default {", "moduleExports.handler = {")
		.replaceAll(/^export const (\w+) =/gm, "moduleExports.$1 =");
	const moduleExports: {
		handler?: {
			fetch: (
				request: Request,
				env: unknown,
				ctx: unknown,
			) => Promise<Response>;
		};
	} = {};
	runInNewContext(source, {
		moduleExports,
		userWorkerModule: { fetch, scheduled },
		initializeDB: database,
		initializeCache: cache,
		runAsDelivery: (handler: () => unknown) => handler(),
		withDiagnosticContext: (service: unknown) => service,
		hideOutput: () => undefined,
		runWithPloyContext: (_context: unknown, callback: () => unknown) =>
			callback(),
		Request,
		Response,
		Headers,
		URL,
		crypto,
	});
	const env = { vars: { PUBLIC: "visible" }, __ployDb: {}, __ployBroker: {} };
	const core = {
		fetch: (request: Request) => moduleExports.handler!.fetch(request, env, {}),
	};
	const metadata = {
		organizationId: config.organizationId,
		projectId: config.projectId,
		deploymentId: config.deploymentId,
		cronBindingId: "actual-cron",
		cronBindingName: "MAINTAIN",
		cronExecutionId: "actual-execution",
		databaseBindings: config.databaseBindings,
		cacheBindings: config.cacheBindings,
	};
	return { scheduled, fetch, database, cache, core, metadata };
}
function scheduledRequest(extra: Record<string, string> = {}, body?: string) {
	return new Request("https://deployment.example/_ploy/cron/trigger", {
		method: "POST",
		headers: {
			"X-Ploy-Cron-Trigger": "true",
			"X-Ploy-Cron-Expression": "* * * * *",
			"X-Ploy-Cron-Scheduled-Time": "1700000000000",
			"X-Ploy-Cron-Binding-Id": "actual-cron",
			"X-Ploy-Cron-Name": "MAINTAIN",
			"X-Ploy-Cron-Execution-Id": "actual-execution",
			...extra,
		},
		body,
	});
}
function scheduledPlatformContextTests() {
	it("passes the exact actual SDK binding identities only on private scheduled invocation", async () => {
		const f = scheduledFixture();
		const response = await internalIngress.fetch(
			scheduledRequest(
				{
					"X-Ploy-Project-Id": "forged-project",
					"X-Ploy-Deployment-Id": "forged-deployment",
				},
				JSON.stringify({ platformContext: { projectId: "forged-body" } }),
			),
			{ core: f.core },
		);
		expect(response.status).toBe(200);
		const [event, env] = f.scheduled.mock.calls[0];
		expect(event.platformContext).toEqual(f.metadata);
		expect(env.DB.endpoint).toContain("actual-db");
		expect(env.CACHE.endpoint).toContain("actual-cache");
		expect(env).not.toHaveProperty("platformContext");
		expect(event.cron).toBe("* * * * *");
		expect(event.scheduledTime).toBe(1700000000000);
	});
	it("cannot select a context or scheduled handler using forged public headers or body", async () => {
		const f = scheduledFixture();
		const response = await publicIngress.fetch(
			scheduledRequest(
				{ "X-Ploy-Trusted-Internal": "true" },
				JSON.stringify({ platformContext: f.metadata }),
			),
			{ core: f.core },
		);
		expect(response.status).toBe(200);
		expect(f.scheduled).not.toHaveBeenCalled();
		const [request, env] = f.fetch.mock.calls[0];
		expect(env).not.toHaveProperty("platformContext");
		expect(
			[...request.headers.keys()].some((name: string) =>
				name.startsWith("x-ploy-"),
			),
		).toBe(false);
	});
	it("does not attach metadata to an untrusted cron delivery", async () => {
		const f = scheduledFixture();
		expect((await f.core.fetch(scheduledRequest())).status).toBe(200);
		expect(f.scheduled.mock.calls[0][0]).not.toHaveProperty("platformContext");
	});
	it.each([
		"X-Ploy-Cron-Binding-Id",
		"X-Ploy-Cron-Name",
		"X-Ploy-Cron-Execution-Id",
	])(
		"keeps legacy private cron behavior without incomplete %s metadata",
		async (name) => {
			const f = scheduledFixture();
			const request = scheduledRequest();
			request.headers.delete(name);
			expect(
				(await internalIngress.fetch(request, { core: f.core })).status,
			).toBe(200);
			expect(f.scheduled.mock.calls[0][0]).not.toHaveProperty(
				"platformContext",
			);
		},
	);
	it("does not attach cron metadata to ordinary private fetch invocations", async () => {
		const f = scheduledFixture();
		const request = scheduledRequest();
		request.headers.delete("X-Ploy-Cron-Trigger");
		await internalIngress.fetch(request, { core: f.core });
		expect(f.scheduled).not.toHaveBeenCalled();
		expect(f.fetch.mock.calls[0][1]).not.toHaveProperty("platformContext");
	});
}
describe("private scheduled platform context", scheduledPlatformContextTests);
beforeAll(() => vi.stubGlobal("crypto", webcrypto));
afterAll(() => vi.unstubAllGlobals());
