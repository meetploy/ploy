import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDeploymentCommand } from "./deployment.js";

// Mock the api-client module
const mockClient = {
	GET: vi.fn(),
	POST: vi.fn(),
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

function runDeployment(args: string[]): Promise<unknown> {
	return createDeploymentCommand().parseAsync(args, { from: "user" });
}

describe("deployment command", () => {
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
		process.stderr.write = ((str: string) => {
			consoleErrorOutput.push(String(str));
			return true;
		}) as typeof process.stderr.write;
		// Mock process.exit to throw instead of exiting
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

	describe("deployment view", () => {
		it("displays deployment details", async () => {
			const createdAt = "2024-01-15T10:30:00Z";
			const updatedAt = "2024-01-15T10:35:00Z";
			mockClient.GET.mockResolvedValueOnce({
				data: {
					deployment: {
						id: "deploy123",
						projectId: "proj456",
						status: "success",
						branch: "main",
						commitSha: "abc12345678",
						commitMessage: "feat: add new feature",
						url: "https://example.ploy.app",
						createdAt,
						updatedAt,
						project: {
							id: "proj456",
							name: "my-project",
							deploymentUrl: "https://my-project.ploy.app",
						},
						repository: {
							id: "repo123",
							name: "my-repo",
							fullName: "user/my-repo",
						},
					},
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDeployment(["view", "deploy123"]);

			expect(consoleOutput.join("\n")).toBe(
				[
					"",
					"Deployment Details",
					"==================",
					"",
					"  ID:          deploy123",
					"  Status:      success",
					"  Project:     my-project",
					"  Repository:  user/my-repo",
					"  Branch:      main",
					"  Commit:      abc12345",
					"  Message:     feat: add new feature",
					"  URL:         https://example.ploy.app",
					`  Created:     ${new Date(createdAt).toLocaleString()}`,
					`  Updated:     ${new Date(updatedAt).toLocaleString()}`,
					"",
				].join("\n"),
			);
		});

		it.each([
			["previews", "Commit and branch URLs are private."],
			["all", "Every URL is private"],
			["none", undefined],
			// A server from before the setting was reported.
			[undefined, undefined],
		])(
			"says who can open a deployment with protection %s",
			async (protection, text) => {
				mockClient.GET.mockResolvedValueOnce({
					data: {
						deployment: {
							id: "deploy123",
							status: "success",
							branch: "feature",
							commitSha: "abc12345678",
							createdAt: "2024-01-15T10:30:00Z",
							updatedAt: "2024-01-15T10:35:00Z",
							project: { id: "proj456", name: "my-project" },
							urls: {
								sha: "https://web--abc1234.ploy.app",
								branch: "https://web---feature.ploy.app",
								production: null,
								domains: [],
								protection,
							},
						},
					},
					error: undefined,
					response: { status: 200 },
				});

				await runDeployment(["view", "deploy123"]);

				const output = consoleOutput.join("\n");
				expect(output).toContain("https://web---feature.ploy.app");
				if (text) {
					expect(output).toContain(`  Access:      ${text}`);
				} else {
					expect(output).not.toContain("Access:");
				}
			},
		);

		it("handles deployment not found error", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: undefined,
				error: { message: "Deployment not found" },
				response: { status: 404 },
			});

			await expect(runDeployment(["view", "invalid123"])).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Deployment not found
				The deployment was not found. Check the deployment ID."
			`);
		});

		it("requires deployment ID", async () => {
			await expect(runDeployment(["view"])).rejects.toThrow("process.exit(1)");

			expect(consoleErrorOutput.join("\n")).toContain(
				"missing required argument 'deploymentId'",
			);
		});
	});

	describe("deployment logs", () => {
		it("displays deployment logs", async () => {
			const firstLogTimestamp = "2024-01-15T10:30:00Z";
			const secondLogTimestamp = "2024-01-15T10:30:05Z";
			const thirdLogTimestamp = "2024-01-15T10:30:10Z";
			mockClient.GET.mockResolvedValueOnce({
				data: {
					logs: [
						{
							id: "log1",
							level: "info",
							message: "Starting build...",
							command: "build",
							createdAt: firstLogTimestamp,
						},
						{
							id: "log2",
							level: "info",
							message: "Installing dependencies",
							command: "npm",
							createdAt: secondLogTimestamp,
						},
						{
							id: "log3",
							level: "error",
							message: "Build failed",
							command: null,
							createdAt: thirdLogTimestamp,
						},
					],
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDeployment(["logs", "deploy123"]);

			expect(consoleOutput.join("\n")).toBe(
				[
					"Fetching logs for deployment deploy123...",
					"",
					`${new Date(firstLogTimestamp).toLocaleTimeString()} INFO  [build] Starting build...`,
					`${new Date(secondLogTimestamp).toLocaleTimeString()} INFO  [npm] Installing dependencies`,
					`${new Date(thirdLogTimestamp).toLocaleTimeString()} ERROR Build failed`,
				].join("\n"),
			);
		});

		it("handles empty logs", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { logs: [] },
				error: undefined,
				response: { status: 200 },
			});

			await runDeployment(["logs", "deploy123"]);

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"Fetching logs for deployment deploy123...

				No logs available for this deployment."
			`);
		});
	});

	describe("deployment list", () => {
		it("lists deployments for a project", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					deployments: [
						{
							id: "00028XuGHaAbCdEfGhIj",
							status: "success",
							branch: "main",
							commitSha: "abc12345",
							createdAt: "2024-01-15T10:30:00Z",
						},
						{
							id: "deploy002",
							status: "failure",
							branch: "feature/test",
							commitSha: "def67890",
							createdAt: "2024-01-14T09:00:00Z",
						},
					],
					total: 2,
					limit: 20,
					offset: 0,
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDeployment(["list", "--project", "proj123", "--limit", "20"]);

			expect(mockClient.GET).toHaveBeenCalledWith("/deployments", {
				params: {
					query: {
						projectId: "proj123",
						branch: undefined,
						limit: "20",
					},
				},
			});

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"
				Deployments
				===========

				ID                    STATUS      BRANCH              COMMIT    CREATED
				--------------------------------------------------------------------------------
				00028XuGHaAbCdEfGhIj  success     main                abc12345  1/15/2024
				deploy002             failure     feature/test        def67890  1/14/2024
				"
			`);
		});

		it("rejects a non-numeric --limit", async () => {
			await expect(runDeployment(["list", "--limit", "abc"])).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toContain("Expected a number.");
		});

		it("handles no deployments", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					deployments: [],
					total: 0,
					limit: 20,
					offset: 0,
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDeployment(["list", "--project", "proj123"]);

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(
				`"No deployments found."`,
			);
		});

		it("lists deployments across all projects when no project is given", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					organizations: [
						{ id: "org1", name: "Acme", userRole: "owner", plan: "free" },
					],
				},
				error: undefined,
				response: { status: 200 },
			});
			mockClient.GET.mockResolvedValueOnce({
				data: {
					deployments: [
						{
							id: "00028XuGHaAbCdEfGhIj",
							status: "success",
							branch: "main",
							commitSha: "abc12345",
							createdAt: "2024-01-15T10:30:00Z",
							project: {
								id: "proj1",
								name: "my-project",
								deploymentUrl: "https://my-project.ploy.app",
							},
						},
						{
							id: "deploy002",
							status: "failure",
							branch: "feature/test",
							commitSha: "def67890",
							createdAt: "2024-01-14T09:00:00Z",
							project: {
								id: "proj2",
								name: "other-project",
								deploymentUrl: "https://other-project.ploy.app",
							},
						},
					],
					total: 2,
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDeployment(["list"]);

			expect(mockClient.GET).toHaveBeenCalledWith("/orgs");
			expect(mockClient.GET).toHaveBeenCalledWith(
				"/deployments/by-org/{orgId}",
				{
					params: {
						path: { orgId: "org1" },
						query: { branch: undefined, limit: "20" },
					},
				},
			);

			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"
				Deployments
				===========

				ID                    STATUS      PROJECT               BRANCH              COMMIT    CREATED
				----------------------------------------------------------------------------------------------------
				00028XuGHaAbCdEfGhIj  success     my-project            main                abc12345  1/15/2024
				deploy002             failure     other-project         feature/test        def67890  1/14/2024
				"
			`);
		});
	});

	describe("deployment retry", () => {
		it("retries a deployment", async () => {
			mockClient.POST.mockResolvedValueOnce({
				data: {
					success: true,
					message: "Deployment retry initiated",
					newDeploymentId: "deploy456",
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDeployment(["retry", "deploy123"]);

			expect(mockClient.POST).toHaveBeenCalledWith(
				"/deployments/{deploymentId}/retry",
				{ params: { path: { deploymentId: "deploy123" } } },
			);
			expect(consoleOutput.join("\n")).toMatchInlineSnapshot(`
				"Retrying deployment deploy123...

				Deployment retry initiated successfully

				  New Deployment ID: deploy456
				  Message: Deployment retry initiated"
			`);
		});

		it("retries without the build cache with --clear-cache", async () => {
			mockClient.POST.mockResolvedValueOnce({
				data: {
					success: true,
					message: "Deployment retry initiated",
					newDeploymentId: "deploy457",
				},
				error: undefined,
				response: { status: 200 },
			});

			await runDeployment(["retry", "deploy123", "--clear-cache"]);

			expect(mockClient.POST).toHaveBeenCalledWith(
				"/deployments/{deploymentId}/retry",
				{
					params: { path: { deploymentId: "deploy123" } },
					body: { clearCache: true },
				},
			);
			expect(consoleOutput[0]).toBe(
				"Retrying deployment deploy123 without the build cache...",
			);
		});

		it("handles retry error for non-failed deployment", async () => {
			mockClient.POST.mockResolvedValueOnce({
				data: undefined,
				error: { message: "Cannot retry deployment" },
				response: { status: 400 },
			});

			await expect(runDeployment(["retry", "deploy123"])).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toMatchInlineSnapshot(`
				"Error: Cannot retry deployment
				The deployment cannot be retried (may not be in a failed state)."
			`);
		});
	});

	describe("unknown action", () => {
		it("shows error for unknown action", async () => {
			await expect(runDeployment(["unknown"])).rejects.toThrow(
				"process.exit(1)",
			);

			expect(consoleErrorOutput.join("\n")).toContain(
				"unknown command 'unknown'",
			);
		});
	});
});
