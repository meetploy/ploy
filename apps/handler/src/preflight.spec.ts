import { afterEach, describe, expect, it, vi } from "vitest";

import {
	handlePreflightRequest,
	resolvePreflightDeployment,
	type PreflightDependencies,
} from "./preflight.js";

import type { ResolvedDeployment } from "./api.js";

const target = { projectId: "project", deploymentId: "deployment" };
const dynamicDeployment: ResolvedDeployment = {
	...target,
	organizationId: "org",
	projectKind: "dynamic",
};

function request(
	body: unknown = target,
	init: { method?: string; path?: string } = {},
): Request {
	const method = init.method ?? "POST";
	return new Request(`http://preflight${init.path ?? "/preflight"}`, {
		method,
		body: method === "POST" ? JSON.stringify(body) : undefined,
	});
}

function deps(
	overrides: Partial<PreflightDependencies> = {},
): PreflightDependencies {
	return {
		resolve: vi.fn(async () => dynamicDeployment),
		start: vi.fn(async () => undefined),
		isUnavailable: () => false,
		describe: (error) =>
			error instanceof Error ? error.message : String(error),
		...overrides,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("handlePreflightRequest", () => {
	it("starts a dynamic deployment", async () => {
		const dependencies = deps();

		const response = await handlePreflightRequest(request(), dependencies);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ outcome: "started" });
		expect(dependencies.resolve).toHaveBeenCalledWith(target);
		expect(dependencies.start).toHaveBeenCalledWith(dynamicDeployment);
	});

	it("skips a deployment without a worker", async () => {
		const dependencies = deps({
			resolve: async () => ({ ...dynamicDeployment, projectKind: "static" }),
		});

		const response = await handlePreflightRequest(request(), dependencies);

		expect(await response.json()).toEqual({ outcome: "skipped" });
		expect(dependencies.start).not.toHaveBeenCalled();
	});

	it("reports a deployment that cannot start as definitive", async () => {
		vi.spyOn(console, "info").mockImplementation(() => undefined);
		const response = await handlePreflightRequest(
			request(),
			deps({
				start: async () => {
					throw new Error("Uncaught Error: boom");
				},
			}),
		);

		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({
			outcome: "startup_failed",
			error: "Uncaught Error: boom",
		});
	});

	it("bounds the reported error", async () => {
		vi.spyOn(console, "info").mockImplementation(() => undefined);
		const response = await handlePreflightRequest(
			request(),
			deps({
				start: async () => {
					throw new Error("x".repeat(10_000));
				},
			}),
		);

		const body = (await response.json()) as { error: string };
		expect(body.error).toHaveLength(4_000);
	});

	it("reports platform failures as unavailable, not as the deployment's", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const resolverDown = await handlePreflightRequest(
			request(),
			deps({
				resolve: async () => {
					throw new Error("connect ECONNREFUSED");
				},
			}),
		);
		const storageDown = await handlePreflightRequest(
			request(),
			deps({
				start: async () => {
					throw new Error("storage service is temporarily unavailable");
				},
				isUnavailable: () => true,
			}),
		);

		expect(resolverDown.status).toBe(503);
		expect(await resolverDown.json()).toMatchObject({
			outcome: "unavailable",
		});
		expect(storageDown.status).toBe(503);
		expect(await storageDown.json()).toMatchObject({ outcome: "unavailable" });
	});

	it("answers 404 for a deployment the resolver does not return", async () => {
		const missing = await handlePreflightRequest(
			request(),
			deps({ resolve: async () => null }),
		);
		const other = await handlePreflightRequest(
			request(),
			deps({
				resolve: async () => ({
					...dynamicDeployment,
					deploymentId: "other",
				}),
			}),
		);

		expect(missing.status).toBe(404);
		expect(other.status).toBe(404);
	});

	it.each([
		{ name: "a GET", req: () => request(undefined, { method: "GET" }) },
		{
			name: "another path",
			req: () => request(target, { path: "/preflight/x" }),
		},
		{ name: "a missing target", req: () => request({}) },
		{
			name: "an invalid id",
			req: () => request({ ...target, deploymentId: "../x" }),
		},
		{
			name: "a non-JSON body",
			req: () =>
				new Request("http://preflight/preflight", {
					method: "POST",
					body: "nope",
				}),
		},
	])("rejects $name without resolving anything", async ({ req }) => {
		const dependencies = deps();

		const response = await handlePreflightRequest(req(), dependencies);

		expect(response.status).toBe(400);
		expect(dependencies.resolve).not.toHaveBeenCalled();
	});
});

describe("resolvePreflightDeployment", () => {
	it("asks the internal resolver for the uploading deployment", async () => {
		const fetch = vi.fn(async () => Response.json(dynamicDeployment));

		const resolved = await resolvePreflightDeployment({ fetch }, target);

		expect(resolved).toEqual(dynamicDeployment);
		expect(fetch).toHaveBeenCalledWith(
			"http://internal/deployment-resolver/preflight/project/deployment",
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});

	it("returns null for a missing deployment and throws for a failing resolver", async () => {
		await expect(
			resolvePreflightDeployment(
				{ fetch: async () => new Response("{}", { status: 404 }) },
				target,
			),
		).resolves.toBeNull();
		await expect(
			resolvePreflightDeployment(
				{ fetch: async () => new Response("{}", { status: 500 }) },
				target,
			),
		).rejects.toThrow("Deployment resolver answered 500");
	});
});
