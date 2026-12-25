import { describe, expect, it } from "vitest";

import { describeUserAgent } from "./user-agent.js";

describe("describeUserAgent", () => {
	it.each([
		[
			"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
			"Safari on iOS",
		],
		[
			"Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Edg/130.0",
			"Edge on Windows",
		],
		[
			"Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36",
			"Chrome on Android",
		],
		["MyApp/2.1 CFNetwork/1568 Darwin/24.0", "MyApp/2.1"],
		["<script>alert(1)</script>", null],
		["", null],
		[undefined, null],
	])("%s", (userAgent, expected) => {
		expect(describeUserAgent(userAgent)).toBe(expected);
	});
});
