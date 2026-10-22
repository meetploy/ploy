import { describe, expect, it, vi } from "vitest";

import { resolveDeployment } from "./api.js";

describe("resolveDeployment", () => {
	it("uses the exact runtime route for trusted asynchronous deliveries", async () => {
		const fetch = vi.fn().mockResolvedValue(
			Response.json({
				projectId: "preview-project",
				deploymentId: "preview-deployment",
				organizationId: "org",
			}),
		);

		const result = await resolveDeployment(
			"canonical.example.com",
			{ fetch },
			undefined,
			{
				projectId: "preview-project",
				deploymentId: "preview-deployment",
			},
		);

		expect(result?.deploymentId).toBe("preview-deployment");
		expect(fetch).toHaveBeenCalledWith(
			"http://internal/deployment-resolver/runtime/preview-project/preview-deployment?host=canonical.example.com",
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
	});

	it("keeps browser pins on the host-constrained skew route", async () => {
		const fetch = vi.fn().mockResolvedValue(
			Response.json({
				projectId: "project",
				deploymentId: "deployment",
				organizationId: "org",
			}),
		);

		await resolveDeployment("preview.example.com", { fetch }, "browser-pin");

		expect(fetch).toHaveBeenCalledWith(
			"http://internal/deployment-resolver/resolve?url=preview.example.com&pin=browser-pin",
			expect.any(Object),
		);
	});
});

it("forwards the request ID to deployment resolution", async () => {
	const fetch = vi
		.fn()
		.mockResolvedValue(Response.json({ projectId: "project" }));
	await resolveDeployment(
		"example.test",
		{ fetch },
		undefined,
		undefined,
		"request-id",
	);
	expect(fetch).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({ headers: { "X-Request-Id": "request-id" } }),
	);
});
