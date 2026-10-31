import { createHmac } from "node:crypto";

import { afterEach, describe, expect, test } from "vitest";

import { githubWebhook } from "./github-webhook.js";

const originalWebhookSecret = process.env.GITHUB_WEBHOOK_SECRET;

function webhookRequest(
	body: string,
	signature: string,
	event = "push",
): Request {
	return new Request("http://localhost/webhook", {
		method: "POST",
		headers: {
			"x-github-event": event,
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

	test("ignores signed fork pull requests before touching the database", async () => {
		const secret = "configured-secret";
		process.env.GITHUB_WEBHOOK_SECRET = secret;
		const body = JSON.stringify({
			action: "opened",
			repository: { id: 1 },
			pull_request: { head: { ref: "main", repo: { id: 2 } } },
		});
		const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

		const response = await githubWebhook.request(
			webhookRequest(body, signature, "pull_request"),
		);

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			message: "Fork pull requests do not deploy",
			processed: false,
		});
	});
});
