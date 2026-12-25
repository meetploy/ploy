import { describe, expect, it, vi } from "vitest";

import internalIngress from "./job-ingress.js";

describe("internal ingress", () => {
	it("marks private delivery traffic as trusted", async () => {
		const core = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.headers.get("X-Ploy-Trusted-Internal")).toBe("true");
				expect(request.headers.get("X-Ploy-Workflow-Execute")).toBe(
					"execution-id",
				);
				expect(request.headers.get("X-Ploy-Project-Id")).toBe("project-id");
				expect(request.headers.get("X-Ploy-Deployment-Id")).toBe(
					"deployment-id",
				);
				return new Response("ok");
			}),
		};

		const response = await internalIngress.fetch(
			new Request("http://handler/_ploy/workflow/execute", {
				headers: {
					"X-Ploy-Workflow-Execute": "execution-id",
					"X-Ploy-Project-Id": "project-id",
					"X-Ploy-Deployment-Id": "deployment-id",
				},
			}),
			{ core },
		);

		expect(response.status).toBe(200);
		expect(core.fetch).toHaveBeenCalledTimes(1);
	});
});

describe("isolated background delivery", () => {
	it.each([
		["X-Ploy-Cron-Trigger", "true"],
		["X-Ploy-Queue-Message", "message-id"],
		["X-Ploy-Workflow-Execute", "execution-id"],
		["X-Ploy-Timer-Fire", "timer-id"],
		["X-Ploy-Email-Trigger", "true"],
	])("forwards %s only to the private job process", async (name, value) => {
		const core = { fetch: vi.fn(async () => new Response("http")) };
		const jobs = {
			fetch: vi.fn(async (request: Request) => {
				expect(request.headers.get("X-Ploy-Trusted-Internal")).toBe("true");
				expect(request.headers.get("X-Ploy-Host")).toBe("tenant.example");
				expect(await request.text()).toBe("payload");
				return new Response("job");
			}),
		};
		const response = await internalIngress.fetch(
			new Request("http://handler/_ploy/job", {
				method: "POST",
				headers: { [name]: value, "X-Ploy-Host": "tenant.example" },
				body: "payload",
			}),
			{ core, jobs, HANDLER_JOB_ISOLATION: "true" },
		);
		expect(await response.text()).toBe("job");
		expect(core.fetch).not.toHaveBeenCalled();
		expect(jobs.fetch).toHaveBeenCalledTimes(1);
	});
	it.each([undefined, "false"])(
		"keeps legacy delivery when isolation is %s",
		async (enabled) => {
			const core = { fetch: vi.fn(async () => new Response("legacy")) };
			const jobs = { fetch: vi.fn() };
			const response = await internalIngress.fetch(
				new Request("http://handler/_ploy/job", {
					headers: { "X-Ploy-Queue-Message": "id" },
				}),
				{ core, jobs, HANDLER_JOB_ISOLATION: enabled },
			);
			expect(await response.text()).toBe("legacy");
			expect(jobs.fetch).not.toHaveBeenCalled();
		},
	);
	it("keeps asset and service-binding traffic on the HTTP process", async () => {
		const core = { fetch: vi.fn(async () => new Response("http")) };
		const jobs = { fetch: vi.fn() };
		await internalIngress.fetch(
			new Request("http://handler/asset", {
				headers: {
					"X-Ploy-Asset-Fetch": "deployment-id",
					"X-Ploy-Host": "tenant.example",
				},
			}),
			{ core, jobs, HANDLER_JOB_ISOLATION: "true" },
		);
		expect(core.fetch).toHaveBeenCalledTimes(1);
		expect(jobs.fetch).not.toHaveBeenCalled();
	});
	it("does not retry a job on HTTP after an uncertain delivery", async () => {
		const core = { fetch: vi.fn() };
		const jobs = {
			fetch: vi.fn(async () => {
				throw new Error("connection lost");
			}),
		};
		await expect(
			internalIngress.fetch(
				new Request("http://handler/_ploy/job", {
					headers: { "X-Ploy-Queue-Message": "id" },
				}),
				{ core, jobs, HANDLER_JOB_ISOLATION: "true" },
			),
		).rejects.toThrow("connection lost");
		expect(core.fetch).not.toHaveBeenCalled();
	});
});

it("fails closed when isolated delivery has no job binding", async () => {
	const core = { fetch: vi.fn() };
	const response = await internalIngress.fetch(
		new Request("http://handler/job", {
			headers: { "X-Ploy-Queue-Message": "id" },
		}),
		{ core, HANDLER_JOB_ISOLATION: "true" },
	);
	expect(response.status).toBe(503);
	expect(core.fetch).not.toHaveBeenCalled();
});
