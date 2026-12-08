import { describe, expect, test } from "vitest";

import { queueDeliveryError } from "./queue-delivery.js";

describe("queueDeliveryError", () => {
	test("accepts a 2xx JSON body with success true", async () => {
		await expect(
			queueDeliveryError(new Response(JSON.stringify({ success: true }))),
		).resolves.toBeNull();
	});

	test("reports a non-2xx status with its body", async () => {
		await expect(
			queueDeliveryError(new Response("boom", { status: 500 })),
		).resolves.toBe("Handler returned 500: boom");
	});

	test("reports the error of a 2xx body with success false", async () => {
		await expect(
			queueDeliveryError(
				new Response(JSON.stringify({ success: false, error: "rejected" })),
			),
		).resolves.toBe("rejected");
	});

	test("treats a 2xx body that is not JSON as a failure, like production", async () => {
		await expect(
			queueDeliveryError(new Response("<html>fallthrough</html>")),
		).resolves.toMatch(/^Handler returned an invalid response: /);
	});

	test("treats a 2xx JSON body without success as a failure, like production", async () => {
		await expect(
			queueDeliveryError(new Response(JSON.stringify({ ok: true }))),
		).resolves.toBe("Message processing failed");
		await expect(
			queueDeliveryError(new Response(JSON.stringify({ success: false }))),
		).resolves.toBe("Message processing failed");
	});
});
