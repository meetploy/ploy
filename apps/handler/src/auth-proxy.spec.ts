import { describe, expect, it } from "vitest";

import { authProxyHeaders } from "./serve.js";

describe("authProxyHeaders", () => {
	it("forwards only auth headers and the derived origin and client IP", () => {
		const request = new Request("http://app.example.com/_ploy/auth/signin", {
			method: "POST",
			headers: {
				Cookie: "ploy_session=abc",
				Origin: "https://app.example.com",
				"Content-Type": "application/json",
				"X-Custom": "dropped",
			},
		});
		Object.defineProperty(request, "cf", {
			value: { clientIp: "203.0.113.9" },
		});

		expect(
			authProxyHeaders(request, {
				requestId: "req",
				attemptId: "att",
				publicOrigin: "https://app.example.com",
			}),
		).toEqual({
			"X-Request-Id": "req",
			"X-Ploy-Attempt-Id": "att",
			"X-Ploy-Public-Origin": "https://app.example.com",
			"X-Ploy-Auth-Transport": "browser",
			"X-Ploy-Client-Ip": "203.0.113.9",
			"Content-Type": "application/json",
			Cookie: "ploy_session=abc",
			Origin: "https://app.example.com",
		});
	});
});
