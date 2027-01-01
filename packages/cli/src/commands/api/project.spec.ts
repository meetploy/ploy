import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createProjectCommand } from "./project.js";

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

function runProject(args: string[]): Promise<unknown> {
	return createProjectCommand().parseAsync(args, { from: "user" });
}

describe("project command", () => {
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

	describe("project create", () => {
		const repository = {
			id: 123,
			name: "web",
			full_name: "acme/web",
			description: "Acme website",
			private: true,
			html_url: "https://github.com/acme/web",
			default_branch: "main",
			language: "TypeScript",
			stargazers_count: 0,
			forks_count: 0,
			updated_at: "2026-08-18T00:00:00.000Z",
			pushed_at: "2026-08-18T00:00:00.000Z",
			connected: false,
		};

		it("creates a dynamic project from an owner/name repository", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					repositories: [repository],
					total: 1,
					page: 1,
					per_page: 100,
				},
				error: undefined,
				response: { status: 200 },
			});
			mockClient.POST.mockResolvedValueOnce({
				data: {
					project: {
						id: "proj1",
						name: "web",
						kind: "dynamic",
						deploymentUrl: "web.ploy.app",
						deploymentProtection: "previews",
					},
				},
				error: undefined,
				response: { status: 201 },
			});

			await runProject(["create", "acme/web", "--org", "org1"]);

			expect(mockClient.GET).toHaveBeenCalledWith("/github/repositories", {
				params: {
					query: {
						search: "acme/web",
						per_page: "100",
						source: "database",
					},
				},
			});
			expect(mockClient.POST).toHaveBeenCalledWith("/projects", {
				body: {
					name: "web",
					organizationId: "org1",
					repositoryId: "123",
					description: "Acme website",
					visibility: "private",
					kind: "dynamic",
				},
			});
			expect(consoleOutput.join("\n")).toContain("Project created");
			expect(consoleOutput.join("\n")).toContain("proj1");
			expect(consoleOutput.join("\n")).toContain(
				"  Previews:     Private. Branch and commit URLs need a Ploy sign-in",
			);
		});

		it("supports project overrides and JSON output", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					repositories: [repository],
					total: 1,
					page: 1,
					per_page: 100,
				},
				error: undefined,
				response: { status: 200 },
			});
			const project = {
				id: "proj1",
				name: "marketing",
				kind: "static",
				deploymentUrl: "marketing.ploy.app",
			};
			mockClient.POST.mockResolvedValueOnce({
				data: { project },
				error: undefined,
				response: { status: 201 },
			});

			await runProject([
				"create",
				"acme/web",
				"--org",
				"org1",
				"--name",
				"marketing",
				"--description",
				"Marketing site",
				"--visibility",
				"public",
				"--kind",
				"static",
				"--ploy-config",
				"apps/web/ploy.yaml",
				"--json",
			]);

			expect(mockClient.POST).toHaveBeenCalledWith("/projects", {
				body: {
					name: "marketing",
					organizationId: "org1",
					repositoryId: "123",
					description: "Marketing site",
					visibility: "public",
					kind: "static",
					ployConfigPath: "apps/web/ploy.yaml",
				},
			});
			expect(JSON.parse(consoleOutput.join("\n"))).toEqual(project);
		});

		it("does not create a project when the repository is unavailable", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { repositories: [], total: 0, page: 1, per_page: 100 },
				error: undefined,
				response: { status: 200 },
			});

			await expect(
				runProject(["create", "acme/missing", "--org", "org1"]),
			).rejects.toThrow("process.exit(1)");

			expect(mockClient.POST).not.toHaveBeenCalled();
			expect(consoleErrorOutput.join("\n")).toContain(
				"Repository 'acme/missing' was not found",
			);
		});
	});

	describe("project list", () => {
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
							deploymentUrl: "web",
							urls: {
								production: "https://web.meetploy.app",
								domains: ["https://example.com"],
							},
						},
					],
					total: 1,
					limit: 1,
					offset: 0,
				},
				error: undefined,
				response: { status: 200 },
			});

			await runProject(["list"]);

			const output = consoleOutput.join("\n");
			expect(output).toContain("Projects");
			expect(output).toContain("proj1");
			expect(output).toContain("web");
			expect(output).toContain("Acme");
			expect(output).toContain("https://web.meetploy.app, https://example.com");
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

			await runProject(["list", "--org", "org1", "--json"]);

			const parsed = JSON.parse(consoleOutput.join("\n"));
			expect(parsed).toHaveLength(1);
			expect(parsed[0].id).toBe("proj1");
			expect(parsed[0].organizationName).toBe("org1");
			// Only the projects endpoint is hit when --org is provided
			expect(mockClient.GET).toHaveBeenCalledTimes(1);
		});

		it("supports --organization as an alias for --org", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { projects: [], total: 0, limit: 0, offset: 0 },
				error: undefined,
				response: { status: 200 },
			});

			await runProject(["list", "--organization", "org1"]);

			expect(mockClient.GET).toHaveBeenCalledTimes(1);
			expect(mockClient.GET).toHaveBeenCalledWith("/orgs/{id}/projects", {
				params: { path: { id: "org1" }, query: {} },
			});
		});

		it("hints to run org list when the org is not found", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: undefined,
				error: { message: "Not found" },
				response: { status: 404 },
			});

			await expect(runProject(["list", "--org", "bad"])).rejects.toThrow(
				"process.exit(1)",
			);
			expect(consoleErrorOutput.join("\n")).toContain("ploy api org list");
		});
	});

	describe("project deploy", () => {
		it("deploys a project from a ref", async () => {
			mockClient.POST.mockResolvedValueOnce({
				data: {
					deployment: {
						id: "deploy123",
						branch: "main",
						commitSha: "abc12345678",
						commitMessage: "feat: launch",
						status: "pending",
						url: "web--abc1234",
						urls: {
							sha: "https://web--abc1234.meetploy.app",
							branch: "https://web---main.meetploy.app",
							production: "https://web.meetploy.app",
							domains: ["https://example.com"],
						},
					},
					resolvedFrom: { inputRef: "main", refType: "branch" },
					isNewDeployment: true,
				},
				error: undefined,
				response: { status: 201 },
			});

			await runProject(["deploy", "proj1", "main"]);

			expect(mockClient.POST).toHaveBeenCalledWith("/projects/{id}/deploy", {
				params: { path: { id: "proj1" } },
				body: { ref: "main" },
			});
			expect(consoleOutput.join("\n")).toContain("Deployment started");
			expect(consoleOutput.join("\n")).toContain("deploy123");
			expect(consoleOutput).toEqual(
				expect.arrayContaining([
					"  URL:           https://web--abc1234.meetploy.app",
					"  Branch URL:    https://web---main.meetploy.app",
					"  Production:    https://web.meetploy.app",
					"  Domain:        https://example.com",
				]),
			);
		});

		it("redeploys without the build cache with --clear-cache", async () => {
			mockClient.POST.mockResolvedValueOnce({
				data: {
					deployment: {
						id: "deploy124",
						branch: "main",
						commitSha: "abc12345678",
						status: "pending",
					},
					resolvedFrom: { inputRef: "main", refType: "branch" },
					isNewDeployment: true,
				},
				error: undefined,
				response: { status: 201 },
			});

			await runProject(["redeploy", "proj1", "main", "--clear-cache"]);

			expect(mockClient.POST).toHaveBeenCalledWith("/projects/{id}/deploy", {
				params: { path: { id: "proj1" } },
				body: { ref: "main", clearCache: true },
			});
			expect(consoleOutput.join("\n")).toContain("deploy124");
		});

		it("requires a ref", async () => {
			await expect(runProject(["deploy", "proj1"])).rejects.toThrow(
				"process.exit(1)",
			);
			expect(consoleErrorOutput.join("\n")).toContain(
				"missing required argument 'ref'",
			);
		});
	});

	describe("project env", () => {
		it("outputs JSON when --json is set on env list", async () => {
			const variables = [
				{
					id: "v1",
					key: "API_URL",
					kind: "plaintext",
					version: "version-1",
					value: "[REDACTED]",
				},
			];
			mockClient.GET.mockResolvedValueOnce({
				data: { variables },
				error: undefined,
				response: { status: 200 },
			});

			await runProject(["env", "list", "proj1", "--json"]);

			expect(JSON.parse(consoleOutput.join("\n"))).toEqual(variables);
		});

		it("creates a new plaintext variable with env set --plaintext", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { variables: [] },
				error: undefined,
				response: { status: 200 },
			});
			mockClient.POST.mockResolvedValueOnce({
				data: { id: "v1", key: "API_URL", kind: "plaintext" },
				error: undefined,
				response: { status: 201 },
			});

			await runProject([
				"env",
				"set",
				"proj1",
				"API_URL",
				"https://x",
				"--plaintext",
			]);

			expect(mockClient.POST).toHaveBeenCalledWith(
				"/environment-variables/{projectId}",
				{
					params: { path: { projectId: "proj1" } },
					body: { key: "API_URL", value: "https://x", kind: "plaintext" },
				},
			);
			expect(consoleOutput.join("\n")).toBe("Created API_URL (plaintext).");
		});

		// Regression: values starting with a dash (NODE_OPTIONS flags) were
		// rejected as unknown options, and "--" is stripped for pnpm scripts.
		it.each([
			[["NODE_OPTIONS", "--max-old-space-size=6144", "--plaintext"]],
			[["--plaintext", "NODE_OPTIONS", "--max-old-space-size=6144"]],
			[["NODE_OPTIONS", "--plaintext", "--max-old-space-size=6144"]],
		])("sets a value that starts with a dash (%j)", async (args) => {
			mockClient.GET.mockResolvedValueOnce({
				data: { variables: [] },
				error: undefined,
				response: { status: 200 },
			});
			mockClient.POST.mockResolvedValueOnce({
				data: { id: "v1", key: "NODE_OPTIONS", kind: "plaintext" },
				error: undefined,
				response: { status: 201 },
			});

			const [first, ...rest] = args;
			await runProject(
				first === "--plaintext"
					? ["env", "set", "--plaintext", "proj1", ...rest]
					: ["env", "set", "proj1", ...args],
			);

			expect(mockClient.POST).toHaveBeenCalledWith(
				"/environment-variables/{projectId}",
				{
					params: { path: { projectId: "proj1" } },
					body: {
						key: "NODE_OPTIONS",
						value: "--max-old-space-size=6144",
						kind: "plaintext",
					},
				},
			);
		});

		it("updates an existing variable with env set", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					variables: [{ id: "v1", key: "API_KEY", kind: "secret" }],
				},
				error: undefined,
				response: { status: 200 },
			});
			mockClient.PATCH.mockResolvedValueOnce({
				data: { variable: { id: "v1", key: "API_KEY", kind: "secret" } },
				error: undefined,
				response: { status: 200 },
			});

			await runProject(["env", "set", "proj1", "API_KEY", "sk-123"]);

			expect(mockClient.PATCH).toHaveBeenCalledWith(
				"/environment-variables/{projectId}/{variableId}",
				{
					params: { path: { projectId: "proj1", variableId: "v1" } },
					body: { value: "sk-123", kind: "secret", expectedKey: "API_KEY" },
				},
			);
			expect(consoleOutput.join("\n")).toBe("Updated API_KEY (secret).");
		});

		it("removes a variable with env rm", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: {
					variables: [{ id: "v1", key: "API_KEY", kind: "secret" }],
				},
				error: undefined,
				response: { status: 200 },
			});
			mockClient.DELETE.mockResolvedValueOnce({
				data: { success: true },
				error: undefined,
				response: { status: 200 },
			});

			await runProject(["env", "rm", "proj1", "API_KEY"]);

			expect(mockClient.DELETE).toHaveBeenCalledWith(
				"/environment-variables/{projectId}/{variableId}",
				{
					params: { path: { projectId: "proj1", variableId: "v1" } },
				},
			);
			expect(consoleOutput.join("\n")).toBe("Deleted API_KEY.");
		});

		it("hints to run project list on a 404", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: undefined,
				error: { message: "Project not found" },
				response: { status: 404 },
			});

			await expect(runProject(["env", "list", "bad"])).rejects.toThrow(
				"process.exit(1)",
			);
			expect(consoleErrorOutput.join("\n")).toContain("ploy api project list");
		});
	});

	describe("project delete", () => {
		const project = {
			id: "proj1",
			name: "web",
			kind: "dynamic",
			deploymentUrl: "web.ploy.app",
		};

		it("deletes a project with --yes", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { project },
				error: undefined,
				response: { status: 200 },
			});
			mockClient.DELETE.mockResolvedValueOnce({
				data: { message: "Project deleted successfully" },
				error: undefined,
				response: { status: 200 },
			});

			await runProject(["delete", "proj1", "--yes"]);

			expect(mockClient.DELETE).toHaveBeenCalledWith("/projects/{id}", {
				params: { path: { id: "proj1" } },
			});
			expect(consoleOutput.join("\n")).toBe("Deleted project web (proj1).");
		});

		it("outputs JSON with --json", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { project },
				error: undefined,
				response: { status: 200 },
			});
			mockClient.DELETE.mockResolvedValueOnce({
				data: { message: "Project deleted successfully" },
				error: undefined,
				response: { status: 200 },
			});

			await runProject(["rm", "proj1", "--yes", "--json"]);

			expect(JSON.parse(consoleOutput.join("\n"))).toEqual({
				id: "proj1",
				name: "web",
				deleted: true,
			});
		});

		it("refuses to delete without confirmation in a non-interactive shell", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { project },
				error: undefined,
				response: { status: 200 },
			});

			await expect(runProject(["delete", "proj1"])).rejects.toThrow(
				"process.exit(1)",
			);
			expect(mockClient.DELETE).not.toHaveBeenCalled();
			expect(consoleErrorOutput.join("\n")).toContain("--yes");
		});

		it("explains that only owners and admins can delete", async () => {
			mockClient.GET.mockResolvedValueOnce({
				data: { project },
				error: undefined,
				response: { status: 200 },
			});
			mockClient.DELETE.mockResolvedValueOnce({
				data: undefined,
				error: {
					message:
						"You must be an owner or admin of this organization to perform this action",
				},
				response: { status: 403 },
			});

			await expect(runProject(["delete", "proj1", "--yes"])).rejects.toThrow(
				"process.exit(1)",
			);
			expect(consoleErrorOutput.join("\n")).toContain(
				"Only organization owners and admins can delete a project.",
			);
		});
	});
});
