import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const JWT = "eyJhbGciOiJFUzI1NiJ9.secret-payload.signature";
const REMOTE_URL = `https://t:${JWT}@acme.git.example/org1/app.git`;

const mockClient = {
	GET: vi.fn(),
	POST: vi.fn(),
};

const { runGit } = vi.hoisted(() => ({
	runGit: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
}));

vi.mock("@/lib/api-client.js", () => ({
	getApiClient: vi.fn(() => Promise.resolve(mockClient)),
	ApiClientError: class ApiClientError extends Error {
		public status: number;
		public constructor(message: string, status: number) {
			super(message);
			this.status = status;
		}
	},
}));

vi.mock("@/lib/git.js", () => ({
	runGit,
	hasRemote: vi.fn(async () => false),
	getCurrentBranch: vi.fn(async () => "main"),
}));

vi.mock("@meetploy/tools/cli", () => ({
	readPloyConfig: vi.fn(async () => ({ project: "proj-from-yaml" })),
}));

const { createGitCommand } = await import("./git.js");
const { createPushCommand } = await import("./push.js");
const { createRepositoryCommand } = await import("./api/repository.js");

function mockProject(provider: "ploy" | "github") {
	mockClient.GET.mockImplementation(async (path: string) =>
		path === "/projects/{id}"
			? {
					data: { project: { id: "proj1", repositoryId: "repo1" } },
					response: { status: 200 },
				}
			: {
					data: {
						repository: {
							id: "repo1",
							name: "app",
							provider,
							defaultBranch: "main",
						},
					},
					response: { status: 200 },
				},
	);
	mockClient.POST.mockResolvedValue({
		data: { remoteUrl: REMOTE_URL, expiresAt: "2026-10-11T10:00:00.000Z" },
		error: undefined,
		response: { status: 200 },
	});
}

describe("Ploy Git CLI commands", () => {
	let output: string[];
	const originalLog = console.log;
	const originalError = console.error;
	const originalExit = process.exit.bind(process);

	beforeEach(() => {
		output = [];
		console.log = (...args: unknown[]) => {
			output.push(args.map(String).join(" "));
		};
		console.error = (...args: unknown[]) => {
			output.push(args.map(String).join(" "));
		};
		process.exit = vi.fn((code?: number) => {
			throw new Error(`process.exit(${String(code)})`);
		}) as never;
		vi.clearAllMocks();
		delete process.env.PLOY_PROJECT_ID;
	});

	afterEach(() => {
		console.log = originalLog;
		console.error = originalError;
		process.exit = originalExit;
	});

	it("adds the remote without printing the credential", async () => {
		mockProject("ploy");
		await createGitCommand().parseAsync(
			["remote", "--project", "proj1", "--add", "--ttl", "24h"],
			{ from: "user" },
		);
		expect(mockClient.POST).toHaveBeenCalledWith(
			"/repositories/{repositoryId}/remote-url",
			expect.objectContaining({
				body: { permissions: ["read", "write"], ttlSeconds: 86400 },
			}),
		);
		expect(runGit).toHaveBeenCalledWith(["remote", "add", "ploy", REMOTE_URL]);
		expect(output.join("\n")).not.toContain(JWT);
		expect(output.join("\n")).toContain("git push -u ploy main");
	});

	it("reads the project from ploy.yaml", async () => {
		mockProject("ploy");
		await createGitCommand().parseAsync(["remote"], { from: "user" });
		expect(mockClient.GET).toHaveBeenCalledWith("/projects/{id}", {
			params: { path: { id: "proj-from-yaml" } },
		});
		expect(output.join("\n")).not.toContain(JWT);
	});

	it("refuses GitHub-backed projects", async () => {
		mockProject("github");
		await expect(
			createGitCommand().parseAsync(["remote", "--project", "proj1"], {
				from: "user",
			}),
		).rejects.toThrow("process.exit(1)");
		expect(output.join("\n")).toContain("deploys from GitHub");
		expect(mockClient.POST).not.toHaveBeenCalled();
	});

	it("pushes the current branch through a one-off URL", async () => {
		mockProject("ploy");
		await createPushCommand().parseAsync(["--project", "proj1"], {
			from: "user",
		});
		expect(runGit).toHaveBeenCalledWith(
			["push", REMOTE_URL, "main:refs/heads/main"],
			{ inherit: true },
		);
		expect(output.join("\n")).not.toContain(JWT);
		expect(output.join("\n")).toContain("production deployment");
	});

	it("masks remote URLs unless --json is passed", async () => {
		mockProject("ploy");
		await createRepositoryCommand().parseAsync(["remote-url", "repo1"], {
			from: "user",
		});
		expect(output.join("\n")).not.toContain(JWT);

		output = [];
		await createRepositoryCommand().parseAsync(
			["remote-url", "repo1", "--read-only", "--json"],
			{ from: "user" },
		);
		expect(mockClient.POST).toHaveBeenLastCalledWith(
			"/repositories/{repositoryId}/remote-url",
			expect.objectContaining({
				body: { permissions: ["read"], ttlSeconds: 3600 },
			}),
		);
		expect(output.join("\n")).toContain(JWT);
	});

	it("rejects malformed TTLs", async () => {
		mockProject("ploy");
		await expect(
			createGitCommand().parseAsync(
				["remote", "--project", "proj1", "--ttl", "soon"],
				{ from: "user" },
			),
		).rejects.toThrow("process.exit(1)");
		expect(output.join("\n")).toContain("Invalid --ttl");
	});
});
