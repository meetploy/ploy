import { expect, it } from "vitest";

import { responseErrorMessage } from "./use-ai-chat";

it("shows the reason the API gives", async () => {
	const message = "Try again in 5 minutes.";

	expect(
		await responseErrorMessage(Response.json({ message }, { status: 429 })),
	).toBe(message);
	expect(
		await responseErrorMessage(new Response("Bad gateway", { status: 502 })),
	).toBe("HTTP error: 502");
});
