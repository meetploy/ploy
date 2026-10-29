import { describe, expect, test } from "vitest";

import { sesHeaderMessageId } from "./ses.js";

describe("sesHeaderMessageId", () => {
	test("uses email.amazonses.com in us-east-1 and the region elsewhere", () => {
		expect(sesHeaderMessageId("0100abc", "us-east-1")).toBe(
			"<0100abc@email.amazonses.com>",
		);
		expect(sesHeaderMessageId("0102abc", "eu-west-1")).toBe(
			"<0102abc@eu-west-1.amazonses.com>",
		);
	});
});
