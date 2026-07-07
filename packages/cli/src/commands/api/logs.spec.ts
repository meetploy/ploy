import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { logsCommand, parseLogsArgs } from "./logs.js";

// Mock the api-client module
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

describe("logs command", () => {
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
		// Mock process.exit to throw instead of exiting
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

	describe("parseLogsArgs", () => {
		it("parses project ID with since and level", () => {
			const options = parseLogsArgs([
				"proj123",
				"--since",
				"5m",
				"--level",
				"error",
			]);
			expect(options).toMatchInlineSnapshot(`
				{
				  "level": "error",
				  "projectId": "proj123",
				  "since": "5m",
				}
			`);
		});

		it("parses type, deployment, trace, limit, and json flags", () => {
			const options = parseLogsArgs([
				"proj123",
				"--type",
				"request",
				"--deployment",
				"dep123",
				"--trace",
				"trace123",
				"--limit",
				"50",
				"--json",
			]);
			expect(options).toMatchInlineSnapshot(`
				{
				  "deploymentId": "dep123",
				  "json": true,
				  "limit": 50,
				  "projectId": "proj123",
				  "traceId": "trace123",
				  "type": "request",
				}
			`);
		});

		it("normalizes --type requests to request", () => {
			const options = parseLogsArgs(["proj123", "--type", "requests"]);
			expect(options.type).toBe("request");
		});

		it("rejects invalid --since values", () => {
			expect(() => parseLogsArgs(["proj123", "--since", "10m"])).toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Invalid --since value '10m'

				Valid values: 30s, 1m, 2m, 5m, 30m, 1h, 4h, 12h, 24h, 7d, 30d"
			`);
		});

		it("rejects invalid --type values", () => {
			expect(() => parseLogsArgs(["proj123", "--type", "bogus"])).toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Invalid --type value 'bogus'

				Valid values: live, request, build"
			`);
		});
	});

	describe("logsCommand - live logs", () => {
		it("displays live logs", async () => {
			const firstTimestamp = "2024-01-15T10:30:00Z";
			const secondTimestamp = "2024-01-15T10:30:05Z";
			mockClient.GET.mockResolvedValueOnce({
				data: {
					logs: [
						{
							id: "log1",
							level: "info",
							message: { message: "Server started" },
							timestamp: firstTimestamp,
							createdAt: firstTimestamp,
							requestUrl: "https://app.example.com",
							deploymentId: "dep123",
						},
						{
							id: "log2",
							level: "error",
							message: { message: "Something failed" },
							timestamp: secondTimestamp,
							createdAt: secondTimestamp,
							requestUrl: "https://app.example.com",
							deploymentId: "dep123",
						},
					],
					total: 2,
					limit: 100,
				},
				error: undefined,
				response: { status: 200 },
			});

			await logsCommand({ projectId: "proj123", since: "5m" });

			expect(mockClient.GET).toHaveBeenCalledWith("/projects/{id}/live-logs", {
				params: {
					path: { id: "proj123" },
					query: {
						timeRange: "5m",
						level: undefined,
						deploymentId: undefined,
						traceId: undefined,
						limit: undefined,
					},
				},
			});

			expect(consoleOutput.join("\n")).toBe(
				[
					`${new Date(firstTimestamp).toLocaleTimeString()} INFO  Server started`,
					`${new Date(secondTimestamp).toLocaleTimeString()} ERROR Something failed`,
				].join("\n"),
			);
		});

		it("renders http log messages", async () => {
			const timestamp = "2024-01-15T10:30:00Z";
			mockClient.GET.mockResolvedValueOnce({
				data: {
					logs: [
						{
							id: "log1",
							level: "log",
							message: {
								http: {
									method: "GET",
									path: "/api/users",
									statusCode: 200,
									wallTime: 12,
								},
							},
							timestamp,
							createdAt: timestamp,
							requestUrl: "https://app.example.com",
							deploymentId: "dep123",
						},
					],
					total: 1,
					limit: 100,
				},
				error: undefined,
				response: { status: 200 },
			});

			await logsCommand({ projectId: "proj123", since: "5m" });

			expect(consoleOutput.join("\n")).toBe(
				`${new Date(timestamp).toLocaleTimeString()} LOG   GET /api/users 200 12ms`,
			);
		});

		it("shows a window-aware message when no logs are found", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { logs: [], total: 0, limit: 100 },
				error: undefined,
				response: { status: 200 },
			});

			await logsCommand({ projectId: "proj123", since: "5m" });

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(
				`"No runtime logs found in the last 5m."`,
			);
		});

		it("outputs JSON when requested", async () => {
			const timestamp = "2024-01-15T10:30:00Z";
			const logs = [
				{
					id: "log1",
					level: "info",
					message: { message: "Server started" },
					timestamp,
					createdAt: timestamp,
					requestUrl: "https://app.example.com",
					deploymentId: "dep123",
				},
			];
			mockClient.GET.mockResolvedValueOnce({
				data: { logs, total: 1, limit: 100 },
				error: undefined,
				response: { status: 200 },
			});

			await logsCommand({ projectId: "proj123", json: true });

			expect(JSON.parse(consoleOutput.join("\n"))).toEqual(logs);
		});

		it("hints when more logs are available than shown", async () => {
			const timestamp = "2024-01-15T10:30:00Z";
			mockClient.GET.mockResolvedValueOnce({
				data: {
					logs: [
						{
							id: "log1",
							level: "info",
							message: { message: "Server started" },
							timestamp,
							createdAt: timestamp,
							requestUrl: "https://app.example.com",
							deploymentId: "dep123",
						},
					],
					total: 250,
					limit: 1,
				},
				error: undefined,
				response: { status: 200 },
			});

			await logsCommand({ projectId: "proj123", since: "1h", limit: 1 });

			expect(consoleOutput.join("\n")).toContain(
				"Showing 1 of 250 logs. Use --limit to fetch more or narrow the window with --since.",
			);
		});

		it("handles project not found error", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: undefined,
				error: { message: "Project not found" },
				response: { status: 404 },
			});

			await expect(logsCommand({ projectId: "invalid123" })).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Project not found
				The project was not found. Run 'ploy api project list' to see available project IDs."
			`);
		});
	});

	describe("logsCommand - request logs", () => {
		it("displays request logs", async () => {
			const timestamp = "2024-01-15T10:30:00Z";
			mockClient.GET.mockResolvedValueOnce({
				data: {
					logs: [
						{
							id: "log1",
							level: "log",
							message: {
								http: {
									method: "POST",
									path: "/api/orders",
									statusCode: 201,
									wallTime: 45,
								},
							},
							timestamp,
							createdAt: timestamp,
							deploymentId: "dep123",
						},
					],
					total: 1,
					limit: 100,
				},
				error: undefined,
				response: { status: 200 },
			});

			await logsCommand({
				projectId: "proj123",
				type: "request",
				since: "30m",
			});

			expect(mockClient.GET).toHaveBeenCalledWith(
				"/projects/{id}/request-logs",
				{
					params: {
						path: { id: "proj123" },
						query: {
							timeRange: "30m",
							deploymentId: undefined,
							traceId: undefined,
							limit: undefined,
						},
					},
				},
			);

			expect(consoleOutput.join("\n")).toBe(
				`${new Date(timestamp).toLocaleTimeString()} POST /api/orders 201 45ms`,
			);
		});

		it("rejects --level for request logs", async () => {
			await expect(
				logsCommand({ projectId: "proj123", type: "request", level: "error" }),
			).rejects.toThrow("process.exit(1)");

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(
				`"Error: --level is not supported for request logs"`,
			);
		});
	});

	describe("logsCommand - build logs", () => {
		it("displays build logs", async () => {
			const timestamp = "2024-01-15T10:30:00Z";
			mockClient.GET.mockResolvedValueOnce({
				data: {
					logs: [
						{
							id: "log1",
							level: "info",
							message: { message: "Installing dependencies" },
							command: "npm",
							createdAt: timestamp,
							deploymentId: "dep123",
						},
					],
					total: 1,
					limit: 100,
				},
				error: undefined,
				response: { status: 200 },
			});

			await logsCommand({ projectId: "proj123", type: "build" });

			expect(mockClient.GET).toHaveBeenCalledWith("/projects/{id}/build-logs", {
				params: {
					path: { id: "proj123" },
					query: {
						level: undefined,
						deploymentId: undefined,
						limit: undefined,
					},
				},
			});

			expect(consoleOutput.join("\n")).toBe(
				`${new Date(timestamp).toLocaleString()} INFO  [npm] Installing dependencies`,
			);
		});

		it("rejects invalid --level for build logs", async () => {
			await expect(
				logsCommand({ projectId: "proj123", type: "build", level: "warn" }),
			).rejects.toThrow("process.exit(1)");

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Invalid --level value 'warn' for build logs

				Valid values: info, error, warning"
			`);
		});
	});

	describe("logsCommand - validation", () => {
		it("requires a project ID", async () => {
			await expect(logsCommand({})).rejects.toThrow("process.exit(1)");

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Project ID is required

				Usage: ploy api logs <projectId> [options]

				Run 'ploy api project list' to see available project IDs."
			`);
		});
	});
});
