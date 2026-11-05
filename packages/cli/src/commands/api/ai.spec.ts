import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAiCommand } from "./ai.js";

const mocks = vi.hoisted(() => ({
	getClient: vi.fn(),
	POST: vi.fn(),
	PATCH: vi.fn(),
	GET: vi.fn(),
}));
vi.mock("@/lib/api-client.js", () => ({
	getApiClient: mocks.getClient,
	ApiClientError: class extends Error {
		constructor(
			message: string,
			public status: number,
		) {
			super(message);
		}
	},
}));
let output: ReturnType<typeof vi.spyOn>;
let errors: ReturnType<typeof vi.spyOn>;
const args = [
	"delegate",
	"project",
	"--org",
	"org",
	"--tenant",
	"tenant",
	"--task",
	"task",
	"--models",
	"provider/cheap",
];
async function run(values: string[]) {
	return await createAiCommand()
		.exitOverride()
		.configureOutput({ writeErr: () => undefined })
		.parseAsync(values, { from: "user" });
}
beforeEach(() => {
	vi.resetAllMocks();
	process.exitCode = 0;
	output = vi.spyOn(console, "log").mockImplementation(() => undefined);
	errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
	mocks.getClient.mockResolvedValue(mocks);
	mocks.POST.mockResolvedValue({
		data: {
			token: "sensitive-task-token",
			grantId: "grant",
			expiresAt: Date.now() + 60_000,
		},
		response: { status: 200 },
	});
	mocks.PATCH.mockResolvedValue({
		data: { projectId: "project", enabled: true },
		response: { status: 200 },
	});
	mocks.GET.mockResolvedValue({
		data: { data: [{ id: "actual/cheap" }] },
		response: { status: 200 },
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = 0;
});
describe("AI CLI management", () => {
	it("issues scoped task credentials using the existing platform API client", async () => {
		await run([
			...args,
			"--json",
			"--ttl-seconds",
			"30",
			"--max-requests",
			"2",
			"--deployment",
			"deployment",
			"--rate-requests",
			"1",
			"--rate-window-seconds",
			"10",
		]);
		expect(mocks.POST).toHaveBeenCalledWith(
			"/orgs/{orgId}/projects/{projectId}/ai/delegations",
			{
				params: { path: { orgId: "org", projectId: "project" } },
				body: {
					tenantId: "tenant",
					taskId: "task",
					models: ["provider/cheap"],
					ttlSeconds: 30,
					deploymentId: "deployment",
					maxRequests: 2,
					rate: { requests: 1, windowSeconds: 10 },
				},
			},
		);
		expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({
			token: "sensitive-task-token",
			grantId: "grant",
		});
	});
	it("hides task tokens by default and caps the default lifetime", async () => {
		await run(args);
		expect(JSON.stringify(output.mock.calls)).not.toContain(
			"sensitive-task-token",
		);
		expect(mocks.POST.mock.calls[0][1].body.ttlSeconds).toBe(600);
	});
	it.each(["601", "0", "-1", "1.5", "3junk", "Infinity"])(
		"rejects invalid TTL %s before authenticated network calls",
		async (ttl) => {
			await expect(run([...args, "--ttl-seconds", ttl])).rejects.toThrow();
			expect(mocks.getClient).not.toHaveBeenCalled();
		},
	);
	it.each(["0", "1.5", "3junk", "2147483648"])(
		"rejects invalid request limits %s",
		async (limit) => {
			await expect(run([...args, "--max-requests", limit])).rejects.toThrow();
			expect(mocks.getClient).not.toHaveBeenCalled();
		},
	);
	it("requires paired rate options and revocation confirmation before network calls", async () => {
		await run([...args, "--rate-requests", "1"]);
		expect(process.exitCode).toBe(1);
		expect(mocks.getClient).not.toHaveBeenCalled();
		await run(["revoke", "project", "grant", "--org", "org"]);
		expect(mocks.POST).not.toHaveBeenCalled();
	});
	it("revokes the exact organization/project grant with explicit confirmation", async () => {
		mocks.POST.mockResolvedValue({
			data: { revoked: true },
			response: { status: 200 },
		});
		await run([
			"revoke",
			"project",
			"grant",
			"--org",
			"org",
			"--yes",
			"--json",
		]);
		expect(mocks.POST).toHaveBeenCalledWith(
			"/orgs/{orgId}/projects/{projectId}/ai/delegations/{grantId}/revoke",
			{
				params: {
					path: { orgId: "org", projectId: "project", grantId: "grant" },
				},
				body: { confirmation: "REVOKE" },
			},
		);
	});
	it("configures only the project flag and lists actual model catalog", async () => {
		await run([
			"configure",
			"project",
			"--org",
			"org",
			"--enabled",
			"true",
			"--json",
		]);
		expect(mocks.PATCH).toHaveBeenCalledWith(
			"/orgs/{orgId}/projects/{projectId}/ai/configuration",
			{
				params: { path: { orgId: "org", projectId: "project" } },
				body: { enabled: true },
			},
		);
		await run(["models", "project", "--org", "org", "--json"]);
		expect(mocks.GET).toHaveBeenCalledWith(
			"/orgs/{orgId}/projects/{projectId}/ai/models",
			{ params: { path: { orgId: "org", projectId: "project" } } },
		);
	});
	it("reports entitlement/authorization failures without dumping credentials or response bodies", async () => {
		mocks.POST.mockResolvedValue({
			error: { message: "Owner/admin required", token: "never-log" },
			response: { status: 403 },
		});
		await run([...args, "--json"]);
		expect(process.exitCode).toBe(1);
		expect(output).not.toHaveBeenCalled();
		expect(JSON.stringify(errors.mock.calls)).toContain("403");
		expect(JSON.stringify(errors.mock.calls)).not.toContain("never-log");
	});
});
