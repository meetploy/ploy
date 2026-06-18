import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseProjectArgs, projectCommand } from "./project.js";

const mockClient = {
	GET: vi.fn(),
	POST: vi.fn(),
	PATCH: vi.fn(),
	DELETE: vi.fn(),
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

describe("project command", () => {
	let consoleOutput: string[];
	let consoleErrorOutput: string[];
	const originalLog = console.log;
	const originalError = console.error;
	const originalExit = process.exit.bind(process);

	beforeEach(() => {
		consoleOutput = [];
		consoleErrorOutput = [];
		console.log = (...args: unknown[]) => {
			consoleOutput.push(args.map(String).join(" "));
		};
		console.error = (...args: unknown[]) => {
			consoleErrorOutput.push(args.map(String).join(" "));
		};
		process.exit = vi.fn((code?: number) => {
			throw new Error(`process.exit(${String(code)})`);
		}) as never;
		vi.clearAllMocks();
	});

	afterEach(() => {
		console.log = originalLog;
		console.error = originalError;
		process.exit = originalExit;
	});

	describe("parseProjectArgs", () => {
		it("parses list action", () => {
			expect(parseProjectArgs(["list"])).toMatchInlineSnapshot(`
				{
				  "action": "list",
				}
			`);
		});

		it("parses list with --org and --json", () => {
			expect(parseProjectArgs(["list", "--org", "org123", "--json"]))
				.toMatchInlineSnapshot(`
				{
				  "action": "list",
				  "json": true,
				  "org": "org123",
				}
			`);
		});

		it("parses env set with --plaintext", () => {
			expect(
				parseProjectArgs([
					"env",
					"set",
					"proj1",
					"API_URL",
					"https://x",
					"--plaintext",
				]),
			).toMatchInlineSnapshot(`
				{
				  "action": "env",
				  "envAction": "set",
				  "key": "API_URL",
				  "plaintext": true,
				  "projectId": "proj1",
				  "value": "https://x",
				}
			`);
		});
	});

	describe("projectCommand - list", () => {
		it("lists projects across all organizations", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { organizations: [{ id: "org1", name: "Acme" }] },
				error: undefined,
				response: { status: 200 },
			});
			mockClient.GET.mockResolvedValueOnce({
				data: {
					projects: [
						{
							id: "proj1",
							name: "web",
							kind: "dynamic",
							deploymentUrl: "web.ploy.app",
						},
					],
					total: 1,
					limit: 1,
					offset: 0,
				},
				error: undefined,
				response: { status: 200 },
			});

			await projectCommand({ action: "list" });

			const output = consoleOutput.join("\n");
			expect(output).toContain("Projects");
			expect(output).toContain("proj1");
			expect(output).toContain("web");
			expect(output).toContain("Acme");
			expect(output).toContain("web.ploy.app");
		});

		it("lists projects for a single org with --org and --json", async () => {
			const projects = [
				{
					id: "proj1",
					name: "web",
					kind: "dynamic",
					deploymentUrl: "web.ploy.app",
				},
			];
			mockClient.GET.mockResolvedValueOnce({
				data: { projects, total: 1, limit: 1, offset: 0 },
				error: undefined,
				response: { status: 200 },
			});

			await projectCommand({ action: "list", org: "org1", json: true });

			const parsed = JSON.parse(consoleOutput.join("\n"));
			expect(parsed).toHaveLength(1);
			expect(parsed[0].id).toBe("proj1");
			expect(parsed[0].organizationName).toBe("org1");
			// Only the projects endpoint is hit when --org is provided
			expect(mockClient.GET).toHaveBeenCalledTimes(1);
		});

		it("hints to run org list when the org is not found", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: undefined,
				error: { message: "Not found" },
				response: { status: 404 },
			});

			await expect(
				projectCommand({ action: "list", org: "bad" }),
			).rejects.toThrow("process.exit(1)");
			expect(consoleErrorOutput.join("\n")).toContain("ploy api org list");
		});
	});

	describe("projectCommand - env list", () => {
		it("outputs JSON when --json is set", async () => {
			const variables = [
				{ id: "v1", key: "API_URL", kind: "plaintext", value: "x" },
			];
			mockClient.GET.mockResolvedValueOnce({
				data: { variables },
				error: undefined,
				response: { status: 200 },
			});

			await projectCommand({
				action: "env",
				envAction: "list",
				projectId: "proj1",
				json: true,
			});

			expect(JSON.parse(consoleOutput.join("\n"))).toEqual(variables);
		});

		it("hints to run project list on a 404", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: undefined,
				error: { message: "Project not found" },
				response: { status: 404 },
			});

			await expect(
				projectCommand({
					action: "env",
					envAction: "list",
					projectId: "bad",
				}),
			).rejects.toThrow("process.exit(1)");
			expect(consoleErrorOutput.join("\n")).toContain("ploy api project list");
		});
	});
});
