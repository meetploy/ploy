import { describe, expect, it, vi } from "vitest";

import internalIngress from "./internal-ingress.js";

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

	it("answers health probes without reaching core", async () => {
		const core = { fetch: vi.fn() };

		const response = await internalIngress.fetch(
			new Request("http://handler/_ploy/health"),
			{ core },
		);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("OK");
		expect(core.fetch).not.toHaveBeenCalled();
	});
});
