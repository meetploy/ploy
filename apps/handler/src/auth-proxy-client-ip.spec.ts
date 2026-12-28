import { describe, expect, it, vi } from "vitest";

import { clientIpRateLimitKey } from "@meetploy/shared";

import handler from "./serve.js";

/*
 * Drives a browser sign-in through the handler's real `/_ploy/auth/*` proxy
 * (not the header helper on its own), so the call site that picks the client
 * address is covered. Behind the edge the socket peer is a Caddy pod and the
 * visitor arrives in the ingress-set X-Real-IP; Ploy Auth keys its `*PerIp`
 * limits on `clientIpRateLimitKey` of the forwarded X-Ploy-Client-Ip.
 */

const EDGE_PEER = "10.64.3.9:40000";

/** The X-Ploy-Client-Ip the handler forwards to Ploy Auth for one visitor. */
async function forwardedClientIp(visitor: string): Promise<string | null> {
	const internal = vi.fn(
		async (_input: RequestInfo | URL, _init?: RequestInit) =>
			new Response("{}", {
				headers: { "Content-Type": "application/json" },
			}),
	);
	const env = {
		PLOY_CLIENT_IP_HEADER: "X-Ploy-Client-IP",
		internal: { fetch: internal },
		memoryCache: {
			read: vi.fn().mockResolvedValue({
				manifest: null,
				deployment: {
					projectId: "project",
					organizationId: "org",
					deploymentId: "deployment",
					projectKind: "dynamic",
					authBinding: { databaseId: "auth-db" },
				},
			}),
		},
	};
	const request = new Request("https://app.example.com/_ploy/auth/signin", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Real-IP": visitor,
		},
		body: "{}",
	});
	Object.defineProperty(request, "cf", { value: { clientIp: EDGE_PEER } });

	const response = await handler.fetch(
		request,
		env as never,
		{
			waitUntil: () => {},
			passThroughOnException: () => {},
		} as never,
	);
	expect(response.status).toBe(200);

	const authCall = internal.mock.calls.find(([input]) =>
		String(input).includes("/runtime/project/deployment/auth/signin"),
	);
	if (!authCall) {
		throw new Error("handler did not proxy the sign-in to Ploy Auth");
	}
	return new Headers(authCall[1]?.headers).get("X-Ploy-Client-Ip");
}

describe("/_ploy/auth proxy client IP (serve.ts call site)", () => {
	it("keys IPv6 visitors behind the edge on their /64, not on the edge peer", async () => {
		const sameNetA = await forwardedClientIp("2001:db8:1:2::a");
		const sameNetB = await forwardedClientIp("2001:db8:1:2:ffff::b");
		const otherNet = await forwardedClientIp("2001:db8:1:3::a");

		expect([sameNetA, sameNetB, otherNet]).toEqual([
			"2001:db8:1:2::a",
			"2001:db8:1:2:ffff::b",
			"2001:db8:1:3::a",
		]);
		expect(clientIpRateLimitKey(sameNetA)).toBe("2001:db8:1:2::/64");
		expect(clientIpRateLimitKey(sameNetB)).toBe("2001:db8:1:2::/64");
		expect(clientIpRateLimitKey(otherNet)).toBe("2001:db8:1:3::/64");
	});
});
