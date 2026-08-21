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
			"test-internal-api-secret",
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

		await resolveDeployment(
			"preview.example.com",
			{ fetch },
			"test-internal-api-secret",
			"browser-pin",
		);

		expect(fetch).toHaveBeenCalledWith(
			"http://internal/deployment-resolver/resolve?url=preview.example.com&pin=browser-pin",
			expect.objectContaining({ headers: expect.any(Headers) }),
		);
	});
});
