import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createRepositoryCommand } from "./repository.js";

const mockClient = {
	GET: vi.fn(),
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

function runRepository(args: string[]): Promise<unknown> {
	return createRepositoryCommand().parseAsync(args, { from: "user" });
}

describe("repository delete", () => {
	let consoleOutput: string[];
	let consoleErrorOutput: string[];
	const originalLog = console.log;
	const originalError = console.error;
	const originalExit = process.exit.bind(process);

	const repository = {
		id: "repo1",
		name: "web",
		defaultBranch: "main",
	};

	function mockFound(): void {
		mockClient.GET.mockResolvedValueOnce({
			data: { repository, projects: [], sync: null },
			error: undefined,
			response: { status: 200 },
		});
	}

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

	it("deletes a repository with --yes", async () => {
		mockFound();
		mockClient.DELETE.mockResolvedValueOnce({
			data: { message: "Repository deleted" },
			error: undefined,
			response: { status: 200 },
		});

		await runRepository(["delete", "repo1", "--org", "org1", "--yes"]);

		expect(mockClient.DELETE).toHaveBeenCalledWith(
			"/orgs/{orgId}/repositories/{repositoryId}",
			{
				params: { path: { orgId: "org1", repositoryId: "repo1" } },
				body: { confirm: "DELETE" },
			},
		);
		expect(consoleOutput.join("\n")).toBe("Deleted repository web (repo1).");
	});

	it("outputs JSON with --json", async () => {
		mockFound();
		mockClient.DELETE.mockResolvedValueOnce({
			data: { message: "Repository deleted" },
			error: undefined,
			response: { status: 200 },
		});

		await runRepository(["rm", "repo1", "--org", "org1", "--yes", "--json"]);

		expect(JSON.parse(consoleOutput.join("\n"))).toEqual({
			id: "repo1",
			name: "web",
			deleted: true,
		});
	});

	it("refuses to delete without confirmation in a non-interactive shell", async () => {
		mockFound();

		await expect(
			runRepository(["delete", "repo1", "--org", "org1"]),
		).rejects.toThrow("process.exit(1)");
		expect(mockClient.DELETE).not.toHaveBeenCalled();
		expect(consoleErrorOutput.join("\n")).toContain("--yes");
	});

	it("points at the project when one still uses the repository", async () => {
		mockFound();
		mockClient.DELETE.mockResolvedValueOnce({
			data: undefined,
			error: {
				message: "Delete or move the projects using this repository first",
			},
			response: { status: 409 },
		});

		await expect(
			runRepository(["delete", "repo1", "--org", "org1", "--yes"]),
		).rejects.toThrow("process.exit(1)");
		expect(consoleErrorOutput.join("\n")).toContain("ploy api project delete");
	});

	it("explains that only owners and admins can delete", async () => {
		mockFound();
		mockClient.DELETE.mockResolvedValueOnce({
			data: undefined,
			error: { message: "Forbidden" },
			response: { status: 403 },
		});

		await expect(
			runRepository(["delete", "repo1", "--org", "org1", "--yes"]),
		).rejects.toThrow("process.exit(1)");
		expect(consoleErrorOutput.join("\n")).toContain(
			"Only organization owners and admins can delete a repository.",
		);
	});
});
