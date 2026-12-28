import { afterEach, describe, expect, it, vi } from "vitest";

import { authBinding, proxiedRequest } from "./auth-binding.test-support.js";

/*
 * Ploy Auth limits session checks from an app's server code per session and
 * all others per client address. The two are told apart by the marker the
 * public `/_ploy/auth/*` proxy sets on every request it forwards.
 */

const TRANSPORT = "X-Ploy-Auth-Transport";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("telling session checks through the binding from public ones", () => {
	it.each([
		["no marker", {}],
		["another marker", { [TRANSPORT]: "worker" }],
		["an empty marker", { [TRANSPORT]: "" }],
		["the headers of a binding call", { "Content-Type": "application/json" }],
	])("marks a public request sent with %s", async (_name, headers) => {
		const { headers: received } = await proxiedRequest("/me", {
			headers: {
				Authorization: "Bearer token",
				"X-Ploy-Client-IP": "198.51.100.7",
				...headers,
			},
		});
		expect(received.get(TRANSPORT)).toBe("browser");
		expect(received.get("X-Ploy-Client-Ip")).toBe("198.51.100.7");
	});

	it("sends only the token with a check through the binding", async () => {
		const received: Request[] = [];
		const auth = await authBinding(async (request) => {
			received.push(request);
			return Response.json({ user: { id: "user" } });
		});
		await expect(auth.getUser("token")).resolves.toEqual({ id: "user" });
		await expect(auth.verifyToken("token")).resolves.toBe(true);
		for (const request of received) {
			expect(Object.fromEntries(request.headers)).toEqual({
				authorization: "Bearer token",
				"content-type": "application/json",
			});
		}
		expect(received).toHaveLength(2);
	});
});

describe("what a worker sees when a session check fails", () => {
	const json = (status: number, code?: string) => async () =>
		Response.json({ message: "message", code }, { status });

	it("returns null from getUser without a session", async () => {
		const auth = await authBinding(json(401, "unauthorized"));
		await expect(auth.getUser("token")).resolves.toBeNull();
		await expect(auth.verifyToken("token")).resolves.toBe(false);
	});

	it.each([
		["over the limit", json(429, "rate_limited"), 429, "rate_limited"],
		["on a server error", json(500), 500, undefined],
		[
			"when the service is unreachable",
			() => Promise.reject(new Error("offline")),
			503,
			undefined,
		],
	])(
		"throws from getUser %s, with the status",
		async (_name, respond, status, code) => {
			const auth = await authBinding(respond);
			const error = await auth.getUser("token").catch((e: unknown) => e);
			expect(error).toBeInstanceOf(Error);
			expect(error).toMatchObject({ status, ...(code ? { code } : {}) });
			await expect(auth.verifyToken("token")).resolves.toBe(false);
		},
	);
});
