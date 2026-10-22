import { afterEach, describe, expect, test } from "vitest";

import { githubWebhook } from "./github-webhook.js";

const originalWebhookSecret = process.env.GITHUB_WEBHOOK_SECRET;

function webhookRequest(body: string, signature: string): Request {
	return new Request("http://localhost/webhook", {
		method: "POST",
		headers: {
			"x-github-event": "push",
			"x-github-delivery": "delivery-id",
			"x-hub-signature-256": signature,
		},
		body,
	});
}

afterEach(() => {
	if (originalWebhookSecret === undefined) {
		delete process.env.GITHUB_WEBHOOK_SECRET;
	} else {
		process.env.GITHUB_WEBHOOK_SECRET = originalWebhookSecret;
	}
});

describe("GitHub webhook verification", () => {
	test("fails closed when the webhook secret is not configured", async () => {
		delete process.env.GITHUB_WEBHOOK_SECRET;

		const response = await githubWebhook.request(
			webhookRequest("not-json", `sha256=${"0".repeat(64)}`),
		);

		expect(response.status).toBe(503);
		await expect(response.json()).resolves.toEqual({
			error: "Webhook is not configured",
		});
	});

	test("rejects an invalid signature before parsing the payload", async () => {
		process.env.GITHUB_WEBHOOK_SECRET = "configured-secret";

		const response = await githubWebhook.request(
			webhookRequest("not-json", `sha256=${"0".repeat(64)}`),
		);

		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({
			error: "Invalid signature",
		});
	});
});
