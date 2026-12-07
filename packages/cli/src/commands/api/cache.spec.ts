import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createCacheCommand } from "./cache.js";

const mockClient = {
	GET: vi.fn(),
	DELETE: vi.fn(),
};

const mockQuestion = vi.hoisted(() => vi.fn());

vi.mock("node:readline/promises", () => ({
	createInterface: vi.fn(() => ({ question: mockQuestion, close: vi.fn() })),
}));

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

function runCache(args: string[]): Promise<unknown> {
	return createCacheCommand().parseAsync(args, { from: "user" });
}

const caches = {
	data: {
		caches: [
			{
				id: "cache001",
				name: "sessions",
				createdAt: "2024-01-10T08:00:00Z",
				updatedAt: "2024-01-10T08:00:00Z",
				bindingsCount: 0,
			},
			{
				id: "cache002",
				name: "scratch",
				createdAt: "2024-01-10T08:00:00Z",
				updatedAt: "2024-01-10T08:00:00Z",
				bindingsCount: 1,
			},
			{
				id: "cache003",
				name: "scratch",
				createdAt: "2024-01-10T08:00:00Z",
				updatedAt: "2024-01-10T08:00:00Z",
				bindingsCount: 0,
			},
		],
	},
	error: undefined,
	response: { status: 200 },
};

const deleted = {
	data: { message: "Cache deleted", id: "cache001", name: "sessions" },
	error: undefined,
	response: { status: 200 },
};

describe("cache command", () => {
	let consoleOutput: string[];
	let consoleErrorOutput: string[];
	const originalLog = console.log;
	const originalError = console.error;
	const originalExit = process.exit.bind(process);
	const originalIsTTY = process.stdin.isTTY;

	function setTTY(value: boolean) {
		Object.defineProperty(process.stdin, "isTTY", {
			value,
			configurable: true,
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
		setTTY(originalIsTTY);
	});

	it("lists the organization's caches", async () => {
		mockClient.GET.mockResolvedValueOnce(caches);

		await runCache(["list", "--org", "org123"]);

		expect(mockClient.GET).toHaveBeenCalledWith("/orgs/org/{orgId}/caches", {
			params: { path: { orgId: "org123" } },
		});
		const output = consoleOutput.join("\n");
		expect(output).toContain("cache001");
		expect(output).toContain("sessions");
	});

	it("lists caches as JSON", async () => {
		mockClient.GET.mockResolvedValueOnce(caches);

		await runCache(["list", "--org", "org123", "--json"]);

		expect(JSON.parse(consoleOutput.join("\n"))).toEqual(caches.data.caches);
	});

	it("deletes a cache by ID with --yes", async () => {
		mockClient.GET.mockResolvedValueOnce(caches);
		mockClient.DELETE.mockResolvedValueOnce(deleted);

		await runCache(["delete", "cache001", "--org", "org123", "--yes"]);

		expect(mockClient.DELETE).toHaveBeenCalledWith(
			"/orgs/org/{orgId}/caches/{cacheId}",
			{
				params: { path: { orgId: "org123", cacheId: "cache001" } },
				body: { confirm: "DELETE" },
			},
		);
		expect(consoleOutput.join("\n")).toBe("Deleted cache sessions (cache001).");
	});

	it("resolves a unique cache name", async () => {
		mockClient.GET.mockResolvedValueOnce(caches);
		mockClient.DELETE.mockResolvedValueOnce(deleted);

		await runCache([
			"delete",
			"sessions",
			"--org",
			"org123",
			"--yes",
			"--json",
		]);

		expect(mockClient.DELETE.mock.calls[0]?.[1]).toMatchObject({
			params: { path: { cacheId: "cache001" } },
		});
		expect(JSON.parse(consoleOutput.join("\n"))).toEqual({
			id: "cache001",
			name: "sessions",
			deleted: true,
		});
	});

	it("refuses an ambiguous name", async () => {
		mockClient.GET.mockResolvedValueOnce(caches);

		await expect(
			runCache(["delete", "scratch", "--org", "org123", "--yes"]),
		).rejects.toThrow("process.exit(1)");

		expect(mockClient.DELETE).not.toHaveBeenCalled();
		expect(consoleErrorOutput.join("\n")).toContain(
			"Several caches are named 'scratch' (cache002, cache003)",
		);
	});

	it("requires --yes without a terminal", async () => {
		setTTY(false);
		mockClient.GET.mockResolvedValueOnce(caches);

		await expect(
			runCache(["delete", "cache001", "--org", "org123"]),
		).rejects.toThrow("process.exit(1)");

		expect(mockClient.DELETE).not.toHaveBeenCalled();
		expect(consoleErrorOutput.join("\n")).toContain(
			"Re-run with --yes to confirm.",
		);
	});

	it("deletes after the typed name matches", async () => {
		setTTY(true);
		mockQuestion.mockResolvedValueOnce("sessions\n");
		mockClient.GET.mockResolvedValueOnce(caches);
		mockClient.DELETE.mockResolvedValueOnce(deleted);

		await runCache(["delete", "cache001", "--org", "org123"]);

		expect(mockQuestion).toHaveBeenCalledWith(
			"Type the cache name 'sessions' to confirm deletion: ",
		);
		expect(mockClient.DELETE).toHaveBeenCalledTimes(1);
	});

	it("keeps the cache when the typed name differs", async () => {
		setTTY(true);
		mockQuestion.mockResolvedValueOnce("other");
		mockClient.GET.mockResolvedValueOnce(caches);

		await expect(
			runCache(["delete", "cache001", "--org", "org123"]),
		).rejects.toThrow("process.exit(1)");

		expect(mockClient.DELETE).not.toHaveBeenCalled();
		expect(consoleErrorOutput.join("\n")).toContain(
			"The name did not match. Nothing was deleted.",
		);
	});

	it("reports a cache a project still binds", async () => {
		mockClient.GET.mockResolvedValueOnce(caches);
		mockClient.DELETE.mockResolvedValueOnce({
			data: undefined,
			error: {
				message:
					"Cache is still bound to web (proj1) as cache binding CACHE. Remove the binding from ploy.yaml and redeploy, or delete the project, first.",
			},
			response: { status: 409 },
		});

		await expect(
			runCache(["delete", "cache001", "--org", "org123", "--yes"]),
		).rejects.toThrow("process.exit(1)");

		expect(consoleErrorOutput.join("\n")).toContain(
			"Cache is still bound to web (proj1) as cache binding CACHE.",
		);
	});
});
