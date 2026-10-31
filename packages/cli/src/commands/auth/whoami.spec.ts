import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { whoamiCommand } from "./whoami.js";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	apiUrl: vi.fn(),
	client: vi.fn(),
}));
vi.mock("../../lib/config.js", () => ({ getApiUrl: mocks.apiUrl }));
vi.mock("../../lib/api-client.js", () => ({
	getApiClient: mocks.client,
	ApiClientError: class extends Error {
		public constructor(
			message: string,
			public status: number,
		) {
			super(message);
		}
	},
}));
beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, "log").mockImplementation(() => {});
	mocks.apiUrl.mockResolvedValue("https://api.example.test");
	mocks.client.mockResolvedValue({ GET: mocks.get });
	mocks.get.mockResolvedValue({
		data: {
			user: {
				id: "canonical-user",
				email: "private-email",
				token: "secret-session",
			},
			session: { token: "secret-session" },
		},
		response: new Response(null, { status: 200 }),
	});
});
afterEach(() => vi.restoreAllMocks());

function identityTests() {
	test("projects only canonical issuer and verified subject", async () => {
		await whoamiCommand({ json: true });
		expect(mocks.get).toHaveBeenCalledWith("/user/me", { redirect: "error" });
		expect(console.log).toHaveBeenCalledWith(
			'{"issuer":"https://api.example.test","subject":"canonical-user"}',
		);
		expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(
			"secret-session",
		);
		expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(
			"private-email",
		);
	});
	test.each([
		"http://untrusted.test",
		"https://user:secret@example.test",
		"https://api.example.test?token=secret",
		"not-a-url-secret",
	])("rejects unsafe issuer before sending credentials", async (url) => {
		mocks.apiUrl.mockResolvedValue(url);
		await expect(whoamiCommand()).rejects.toThrow("API URL");
		expect(mocks.client).not.toHaveBeenCalled();
	});
	test("loopback self-host development is supported", async () => {
		mocks.apiUrl.mockResolvedValue("http://127.0.0.1:4002/");
		await whoamiCommand({ json: true });
		expect(console.log).toHaveBeenCalledWith(
			'{"issuer":"http://127.0.0.1:4002","subject":"canonical-user"}',
		);
	});
	test("auth failures never reflect raw session/provider response", async () => {
		mocks.get.mockResolvedValue({
			error: { message: "secret-reflection" },
			response: new Response(null, { status: 401 }),
		});
		await expect(whoamiCommand()).rejects.toThrow("Unable to verify");
		expect(console.log).not.toHaveBeenCalled();
	});
	test("network failures never expose request or credentials", async () => {
		mocks.get.mockRejectedValue(new Error("Bearer secret-session"));
		await expect(whoamiCommand()).rejects.toThrow("Unable to verify");
		expect(console.log).not.toHaveBeenCalled();
	});
	test("invalid subject cannot inject terminal output", async () => {
		mocks.get.mockResolvedValue({
			data: { user: { id: "user\nsecret" } },
			response: new Response(null, { status: 200 }),
		});
		await expect(whoamiCommand()).rejects.toThrow("Unable to verify");
		expect(console.log).not.toHaveBeenCalled();
	});
}

describe("safe canonical CLI identity", identityTests);
