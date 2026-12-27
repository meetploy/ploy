import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createOrgCommand } from "./org.js";

const mockClient = {
	GET: vi.fn(),
};

vi.mock("@/lib/api-client.js", () => ({
	getApiClient: vi.fn(() => Promise.resolve(mockClient)),
	ApiClientError: class ApiClientError extends Error {
		public status: number;
		public code?: string;
		public constructor(message: string, status: number, code?: string) {
			super(message);
			this.status = status;
			this.code = code;
		}
	},
}));

function runOrg(args: string[]): Promise<unknown> {
	return createOrgCommand().parseAsync(args, { from: "user" });
}

describe("org command", () => {
	let consoleOutput: string[];
	let consoleErrorOutput: string[];
	const originalLog = console.log;
	const originalError = console.error;
	const originalExit = process.exit.bind(process);
	const originalStderrWrite = process.stderr.write.bind(process.stderr);

	beforeEach(() => {
		consoleOutput = [];
		consoleErrorOutput = [];
		console.log = (...args: unknown[]) => {
			consoleOutput.push(args.map(String).join(" "));
		};
		console.error = (...args: unknown[]) => {
			consoleErrorOutput.push(args.map(String).join(" "));
		};
		// Commander writes its own errors (unknown command, invalid option)
		// directly to stderr
		process.stderr.write = ((str: string) => {
			consoleErrorOutput.push(String(str));
			return true;
		}) as typeof process.stderr.write;
		process.exit = vi.fn((code?: number) => {
			throw new Error(`process.exit(${String(code)})`);
		}) as never;
		vi.clearAllMocks();
	});

	afterEach(() => {
		console.log = originalLog;
		console.error = originalError;
		process.stderr.write = originalStderrWrite;
		process.exit = originalExit;
	});

	describe("org list", () => {
		it("displays organizations as a table", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					organizations: [
						{ id: "org123", name: "Acme", userRole: "owner", plan: "pro" },
					],
				},
				error: undefined,
				response: { status: 200 },
			});

			await runOrg(["list"]);

			const output = consoleOutput.join("\n");
			expect(output).toContain("Organizations");
			expect(output).toContain("org123");
			expect(output).toContain("Acme");
			expect(output).toContain("owner");
			expect(output).toContain("pro");
		});

		it("supports the ls alias", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { organizations: [] },
				error: undefined,
				response: { status: 200 },
			});

			await runOrg(["ls"]);

			expect(consoleOutput.join("\n")).toBe("No organizations found.");
		});

		it("outputs JSON when --json is set", async () => {
			const organizations = [
				{ id: "org123", name: "Acme", userRole: "owner", plan: "pro" },
			];
			mockClient.GET.mockResolvedValueOnce({
				data: { organizations },
				error: undefined,
				response: { status: 200 },
			});

			await runOrg(["list", "--json"]);

			expect(JSON.parse(consoleOutput.join("\n"))).toEqual(organizations);
		});

		it("handles the empty case", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { organizations: [] },
				error: undefined,
				response: { status: 200 },
			});

			await runOrg(["list"]);

			expect(consoleOutput.join("\n")).toBe("No organizations found.");
		});

		it("handles API errors", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: undefined,
				error: { message: "Unauthorized" },
				response: { status: 401 },
			});

			await expect(runOrg(["list"])).rejects.toThrow("process.exit(1)");
			expect(consoleErrorOutput.join("\n")).toContain("Error: Unauthorized");
		});
	});

	describe("unknown action", () => {
		it("errors on an unknown action", async () => {
			await expect(runOrg(["bogus"])).rejects.toThrow("process.exit(1)");
			expect(consoleErrorOutput.join("\n")).toContain("unknown command");
		});
	});
});
