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

	it("keys on the ingress-set X-Real-IP behind the platform edge, never the edge peer", () => {
		const request = new Request("http://app.example.com/_ploy/auth/signin", {
			method: "POST",
			headers: { "X-Real-IP": "198.51.100.7" },
		});
		Object.defineProperty(request, "cf", {
			value: { clientIp: "10.64.3.9:40000" },
		});
		expect(
			authProxyHeaders(request, {
				requestId: "req",
				attemptId: "att",
				publicOrigin: "https://app.example.com",
				trustedClientIpHeader: true,
			})["X-Ploy-Client-Ip"],
		).toBe("198.51.100.7");
	});

	it("uses the socket peer without its port when no trusted header is configured", () => {
		const request = new Request("http://app.example.com/_ploy/auth/signin", {
			method: "POST",
			headers: { "X-Real-IP": "198.51.100.1" },
		});
		Object.defineProperty(request, "cf", {
			value: { clientIp: "203.0.113.9:51234" },
		});
		expect(
			authProxyHeaders(request, {
				requestId: "req",
				attemptId: "att",
				publicOrigin: "https://app.example.com",
			})["X-Ploy-Client-Ip"],
		).toBe("203.0.113.9");
	});

	it("sends no client IP when the trusted header is missing or invalid", () => {
		for (const value of [undefined, "not-an-ip", "198.51.100.1, 10.0.0.1"]) {
			const request = new Request("http://app.example.com/_ploy/auth/signin", {
				method: "POST",
				headers: value ? { "X-Real-IP": value } : {},
			});
			Object.defineProperty(request, "cf", {
				value: { clientIp: "10.64.3.9:40000" },
			});
			expect(
				authProxyHeaders(request, {
					requestId: "req",
					attemptId: "att",
					publicOrigin: "https://app.example.com",
					trustedClientIpHeader: true,
				})["X-Ploy-Client-Ip"],
			).toBeUndefined();
		}
	});
});
