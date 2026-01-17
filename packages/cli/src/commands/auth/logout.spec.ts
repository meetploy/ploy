import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearAuthToken, readConfig } from "@/lib/config.js";

import { logoutCommand } from "./logout.js";

// Import after mocking

// Mock the config module
vi.mock("@/lib/config.js", () => ({
	readConfig: vi.fn(),
	clearAuthToken: vi.fn(),
	getConfigFile: vi.fn(() => "/home/user/.ploy/config.json"),
}));

describe("logout command", () => {
	let consoleOutput: string[];
	const originalLog = console.log;

	beforeEach(() => {
		consoleOutput = [];
		console.log = (...args: unknown[]) => {
			consoleOutput.push(args.map(String).join(" "));
		};
		vi.clearAllMocks();
	});

	afterEach(() => {
		console.log = originalLog;
	});

	it("logs out successfully when authenticated", async () => {
		vi.mocked(readConfig).mockResolvedValueOnce({
			auth: {
				accessToken: "test-token-123",
				expiresAt: "2025-01-01T00:00:00Z",
			},
		});

		await logoutCommand();

		expect(clearAuthToken).toHaveBeenCalledOnce();
		expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
			"Logged out successfully.

			Credentials removed from: /home/user/.ploy/config.json"
		`);
	});

	it("shows message when not logged in", async () => {
		vi.mocked(readConfig).mockResolvedValueOnce({});

		await logoutCommand();

		expect(clearAuthToken).not.toHaveBeenCalled();
		expect(consoleOutput.join("\n")).toMatchInlineSnapshot(
			`"You are not logged in."`,
		);
	});

	it("shows message when auth token is empty", async () => {
		vi.mocked(readConfig).mockResolvedValueOnce({
			auth: {},
		});

		await logoutCommand();

		expect(clearAuthToken).not.toHaveBeenCalled();
		expect(consoleOutput.join("\n")).toMatchInlineSnapshot(
			`"You are not logged in."`,
		);
	});
});
