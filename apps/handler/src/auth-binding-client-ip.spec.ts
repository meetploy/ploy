import { afterEach, describe, expect, it, vi } from "vitest";

import { authBinding, proxiedRequest } from "./auth-binding.test-support.js";

/*
 * The visitor's address reaches Ploy Auth two ways. A public request carries
 * the address the ingress saw and the marker of the `/_ploy/auth/*` proxy; the
 * app's own server names it in the body of a binding call, which has neither.
 */

const ORIGIN = "https://app.example.com";
const ip = "198.51.100.1";

interface Sent {
	path: string;
	body: Record<string, unknown>;
	headers: Record<string, string>;
}

/** Calls `PLOY_AUTH` and returns what it sent to Ploy Auth and its result. */
async function call(
	method: string,
	args: unknown[],
	answer: unknown = { success: true },
): Promise<Sent & { result: unknown }> {
	const sent: Sent[] = [];
	const auth = await authBinding(async (request) => {
		sent.push({
			path: new URL(request.url).pathname.split("/auth")[1] ?? "",
			body: (await request.json()) as Record<string, unknown>,
			headers: Object.fromEntries(request.headers),
		});
		return Response.json(answer);
	}, ORIGIN);
	const result = await auth[method]?.(...args);
	expect(sent).toHaveLength(1);
	return { ...sent[0], result } as Sent & { result: unknown };
}

const plain = { "content-type": "application/json" };
const withOrigin = { ...plain, "x-ploy-public-origin": ORIGIN };

afterEach(() => {
	vi.restoreAllMocks();
});

describe("what PLOY_AUTH sends for the visitor's address", () => {
	it("keeps the older sign-up call as it was", async () => {
		const user = { id: "user" };
		const { path, body, headers, result } = await call(
			"signup",
			["a@example.com", "password", { name: "Ada" }],
			{ user },
		);
		expect(path).toBe("/signup");
		expect(body).toEqual({
			email: "a@example.com",
			password: "password",
			metadata: { name: "Ada" },
		});
		expect(headers).toEqual(plain);
		expect(result).toEqual({ user });
	});

	it("signs up for a visitor", async () => {
		const { path, body, headers } = await call("signup", [
			"a@example.com",
			"password",
			{ name: "Ada" },
			{ ip, redirect: "/welcome", transport: "token" },
		]);
		expect(path).toBe("/signup");
		expect(body).toEqual({
			email: "a@example.com",
			password: "password",
			metadata: { name: "Ada" },
			redirect: "/welcome",
			transport: "token",
			clientIp: ip,
		});
		expect(headers).toEqual(withOrigin);
	});

	it("requests an email code", async () => {
		const { path, body, headers, result } = await call("requestEmailCode", [
			"a@example.com",
			{ ip, metadata: { name: "Ada" }, redirect: "/welcome" },
		]);
		expect(path).toBe("/email-code");
		expect(body).toEqual({
			email: "a@example.com",
			metadata: { name: "Ada" },
			redirect: "/welcome",
			clientIp: ip,
		});
		expect(headers).toEqual(withOrigin);
		expect(result).toBeUndefined();
	});

	it("verifies an email code and returns the token pair", async () => {
		const answer = { user: { id: "user" }, session: { accessToken: "a" } };
		const { path, body, headers, result } = await call(
			"verifyEmailCode",
			["a@example.com", "123456", { ip }],
			answer,
		);
		expect(path).toBe("/email-code/verify");
		expect(body).toEqual({
			email: "a@example.com",
			code: "123456",
			transport: "token",
			clientIp: ip,
		});
		expect(headers).toEqual(plain);
		expect(result).toEqual(answer);
	});

	it("requests a password reset", async () => {
		const { path, body, headers, result } = await call("requestPasswordReset", [
			"a@example.com",
			{ ip, redirect: "/sign-in" },
		]);
		expect(path).toBe("/password/forgot");
		expect(body).toEqual({
			email: "a@example.com",
			redirect: "/sign-in",
			clientIp: ip,
		});
		expect(headers).toEqual(withOrigin);
		expect(result).toBeUndefined();
	});

	it("completes a password reset", async () => {
		const { path, body, headers, result } = await call("resetPassword", [
			"token",
			"new password",
			{ ip },
		]);
		expect(path).toBe("/password/reset");
		expect(body).toEqual({
			token: "token",
			password: "new password",
			clientIp: ip,
		});
		expect(headers).toEqual(plain);
		expect(result).toBeUndefined();
	});

	it.each([
		["requestEmailCode", ["a@example.com"], ["email"]],
		["requestPasswordReset", ["a@example.com"], ["email"]],
		["resetPassword", ["token", "new password"], ["token", "password"]],
		[
			"verifyEmailCode",
			["a@example.com", "123456"],
			["email", "code", "transport"],
		],
	])("names no address in %s without options", async (method, args, fields) => {
		const { body } = await call(method, args);
		expect(Object.keys(body)).toEqual(fields);
	});

	it("throws the refusal with its status and code", async () => {
		const auth = await authBinding(async () =>
			Response.json(
				{ message: "Too many requests", code: "rate_limited" },
				{ status: 429 },
			),
		);
		await expect(
			auth.requestEmailCode?.("a@example.com", { ip }) ?? Promise.resolve(),
		).rejects.toMatchObject({ status: 429, code: "rate_limited" });
	});
});

describe("a public request that names an address", () => {
	it.each([
		"/signup",
		"/signin",
		"/email-code",
		"/email-code/verify",
		"/magic-link",
		"/email/verify/request",
		"/password/forgot",
		"/password/reset",
	])("reaches %s marked, with the address the ingress saw", async (path) => {
		const body = JSON.stringify({ email: "a@example.com", clientIp: ip });
		// Exactly what a binding call looks like, plus headers a client may try.
		const extras: Record<string, string>[] = [
			{},
			{ "X-Ploy-Auth-Transport": "binding", "X-Ploy-Public-Origin": "x" },
			{ "X-Real-IP": ip, "X-Forwarded-For": ip },
		];
		for (const extra of extras) {
			const received = await proxiedRequest(path, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Ploy-Client-IP": "192.0.2.1",
					...extra,
				},
				body,
			});
			expect(received.headers.get("X-Ploy-Auth-Transport")).toBe("browser");
			expect(received.headers.get("X-Ploy-Client-Ip")).toBe("192.0.2.1");
			expect(received.headers.get("X-Ploy-Public-Origin")).toBe(
				"http://app.example.com",
			);
			expect(received.body).toBe(body);
		}
	});
});
