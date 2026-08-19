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
				return new Response("ok");
			}),
		};

		const response = await internalIngress.fetch(
			new Request("http://handler/_ploy/workflow/execute", {
				headers: { "X-Ploy-Workflow-Execute": "execution-id" },
			}),
			{ core },
		);

		expect(response.status).toBe(200);
		expect(core.fetch).toHaveBeenCalledTimes(1);
	});
});
