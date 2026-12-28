import { afterEach, describe, expect, test, vi } from "vitest";

import { getPrivateDeployment } from "@/lib/deployment-access";

import { GET } from "./route";

const grant = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server-api", () => ({
	createServerApiClient: () => Promise.resolve({ POST: grant }),
}));

const origin = "https://app---feature.ploy.example";
// The address a standalone server sees in a container.
const open = async (
	query: Record<string, string> = { project: "p1", origin },
) =>
	(
		await GET(
			new Request(
				`https://0.0.0.0:3002/deployment-access?${new URLSearchParams(query).toString()}`,
			),
		)
	).headers.get("Location");

describe("the sign-in of a private deployment", () => {
	afterEach(() => {
		grant.mockReset();
	});

	test("sends a visitor to the login page and back", async () => {
		grant.mockResolvedValue({ response: { status: 401 } });
		const location = await open({ project: "p1", origin, path: "/a?b=c&d" });
		expect(location).toMatch(/^\/login\?/);
		const callbackUrl = new URLSearchParams(location?.split("?")[1]).get(
			"callbackUrl",
		)!;
		expect(callbackUrl).toMatch(/^\/deployment-access\?/);
		expect(
			new URLSearchParams(callbackUrl.slice(callbackUrl.indexOf("?"))).get(
				"path",
			),
		).toBe("/a?b=c&d");
		expect(getPrivateDeployment(callbackUrl)).toEqual({
			host: "app---feature.ploy.example",
		});
	});

	test("never names the address the server listens on", async () => {
		expect(await open({})).toBe("/deployment-access/denied?reason=not-found");
		grant.mockResolvedValue({ response: { status: 403 } });
		expect(await open()).toBe(
			`/deployment-access/denied?reason=forbidden&origin=${encodeURIComponent(origin)}`,
		);
	});

	test("returns a member to the deployment", async () => {
		const redirectUrl = `${origin}/_ploy/access/callback?code=1`;
		grant.mockResolvedValue({
			response: { status: 200 },
			data: { redirectUrl },
		});
		expect(await open()).toBe(redirectUrl);
	});
});

test("an ordinary login is not taken for a private deployment", () => {
	expect(
		getPrivateDeployment("/dashboard?origin=https://a.example"),
	).toBeNull();
	expect(getPrivateDeployment("/deployment-access")).toEqual({ host: null });
	expect(getPrivateDeployment("/deployment-access?origin=nonsense")).toEqual({
		host: null,
	});
});
