import { OpenAPIHono } from "@hono/zod-openapi";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { sandboxOperationRoutes } from "./sandbox-operations.js";

import type { ServerTypes } from "@/vars.js";
import type * as DatabaseModule from "@meetploy/db";
import type * as SharedModule from "@meetploy/shared";

const mocks = vi.hoisted(() => ({
	user: "user-fixture" as string | undefined,
	project: vi.fn(),
	binding: vi.fn(),
	sandboxes: vi.fn(),
	manager: vi.fn(),
	request: vi.fn(),
	token: vi.fn(),
	sign: vi.fn(),
}));
vi.mock("@meetploy/db", async (original) => ({
	...(await original<typeof DatabaseModule>()),
	db: {
		query: {
			project: { findFirst: mocks.project },
			projectSandboxBinding: { findFirst: mocks.binding },
			sandbox: { findMany: mocks.sandboxes },
		},
	},
}));
vi.mock("../middleware/organization-role.js", () => ({
	assertOrganizationManager: mocks.manager,
}));
vi.mock("../lib/sandbox-service-client.js", () => ({
	getSandboxAuthToken: mocks.token,
}));
vi.mock("@meetploy/tools/sandbox-control", () => ({
	requestSandbox: mocks.request,
}));
vi.mock("@meetploy/shared", sharedMock);
const owner = {
	organizationId: "org-fixture",
	confirmation: "project-fixture",
	sandboxConfirmation: "task-fixture",
};
const process = {
	id: "process-fixture",
	pid: 42,
	status: "running",
	exitCode: null,
	startedAt: "2026-01-01T00:00:00Z",
	command: "secret-command",
	env: { TOKEN: "secret-token" },
	logs: "private-logs",
};
function app() {
	const app = new OpenAPIHono<ServerTypes>();
	app.use("*", async (c, next) => {
		if (mocks.user) {
			c.set("user", { id: mocks.user } as never);
		}
		await next();
	});
	return app.route("/projects", sandboxOperationRoutes);
}
function request(
	action: string,
	input: Record<string, unknown> = {},
	sandbox = "task-fixture",
) {
	return app().request(
		`/projects/project-fixture/sandbox-operations/${encodeURIComponent(sandbox)}/${action}`,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer caller-credential-never-forwarded",
			},
			body: JSON.stringify({ ...owner, ...input }),
		},
	);
}
beforeEach(() => {
	vi.clearAllMocks();
	mocks.user = "user-fixture";
	mocks.project.mockResolvedValue({
		id: "project-fixture",
		organizationId: "org-fixture",
	});
	mocks.binding.mockResolvedValue({ bindingName: "TrustedBinding" });
	mocks.manager.mockResolvedValue(undefined);
	mocks.token.mockReturnValue("private-platform-token");
	mocks.sign.mockResolvedValue("signed-project-scope");
	mocks.request.mockImplementation(async (_id: string, action: string) =>
		Response.json(
			action === "exec"
				? {
						stdout: "private-output",
						stderr: "private-error",
						exitCode: 0,
						success: true,
					}
				: action === "processes/start"
					? process
					: action === "processes/peek"
						? { process }
						: action === "processes/logs"
							? {
									chunk: Buffer.from("private-log").toString("base64"),
									nextOffset: 11,
								}
							: {
									ok: true,
									sandbox: {
										id: "record-fixture",
										status: "running",
										command: "secret-command",
										env: "secret-token",
									},
								},
		),
	);
});
function authorizationTests() {
	test("only an authenticated platform user can invoke operator routes", async () => {
		mocks.user = undefined;
		expect((await request("info")).status).toBe(401);
		expect(mocks.request).not.toHaveBeenCalled();
	});
	test("requires current organization owner/admin for every operation", async () => {
		mocks.manager.mockRejectedValue(
			new HTTPException(403, { message: "Owner required" }),
		);
		expect((await request("exec", { command: "true" })).status).toBe(403);
		expect(mocks.request).not.toHaveBeenCalled();
	});
	test("does not allow a cross-organization project lookup", async () => {
		mocks.project.mockResolvedValue(undefined);
		expect(
			(await request("info", { organizationId: "another-org" })).status,
		).toBe(404);
		expect(mocks.project).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({
					id: "project-fixture",
					organizationId: "another-org",
				}),
			}),
		);
		expect(mocks.request).not.toHaveBeenCalled();
	});
	test.each([
		{ confirmation: "different-project" },
		{ sandboxConfirmation: "different-sandbox" },
	])(
		"requires exact project and external ID confirmation %j",
		async (input) => {
			expect((await request("stop", input)).status).toBe(400);
			expect(mocks.request).not.toHaveBeenCalled();
		},
	);
	test("reserved build namespace is never an operator target", async () => {
		expect(
			(
				await request(
					"exec",
					{ command: "true", sandboxConfirmation: "ploy-build:fixture" },
					"ploy-build:fixture",
				)
			).status,
		).toBe(404);
		expect(mocks.request).not.toHaveBeenCalled();
	});
	test.each([
		{ scope: { projectId: "other" } },
		{ launch: { image: "evil" } },
		{ image: "evil" },
		{ capAdd: ["SYS_ADMIN"] },
		{ capabilityProfile: "task-supervisor" },
		{ projectId: "other" },
		{ machineType: "large" },
	])("strict bodies reject authority/recipe forgery %j", async (input) => {
		expect((await request("exec", { command: "true", ...input })).status).toBe(
			400,
		);
		expect(mocks.request).not.toHaveBeenCalled();
	});
	test("destroy requires DELETE in addition to both exact IDs", async () => {
		expect((await request("destroy")).status).toBe(400);
		expect(mocks.request).not.toHaveBeenCalled();
		expect(
			(await request("destroy", { cleanupConfirmation: "DELETE" })).status,
		).toBe(200);
		expect(mocks.request).toHaveBeenCalledWith(
			"task-fixture",
			"destroy",
			{
				scope: {
					organizationId: "org-fixture",
					projectId: "project-fixture",
					externalId: "task-fixture",
					bindingName: "TrustedBinding",
				},
			},
			expect.objectContaining({ token: "private-platform-token" }),
		);
	});
}
function machineTypeTests() {
	const refusal = () =>
		Response.json(
			{ error: "private detail", code: "machine_type_not_allowed" },
			{ status: 403 },
		);
	test.each(
		["launch", "resume"].flatMap((action) =>
			["small", "default", "large"].map((size) => [action, size] as const),
		),
	)("%s passes machine size %s on as the project", async (action, size) => {
		expect((await request(action, { machineType: size })).status).toBe(200);
		expect(mocks.request).toHaveBeenCalledOnce();
		expect(mocks.request).toHaveBeenCalledWith(
			"task-fixture",
			action,
			{
				scope: expect.objectContaining({
					organizationId: "org-fixture",
					projectId: "project-fixture",
				}) as unknown,
				launch: { machineType: size },
			},
			// The static token would skip the service's check of the size.
			expect.objectContaining({ token: "signed-project-scope" }),
		);
	});
	test.each(["launch", "resume"])(
		"%s without a size sends none and stays the platform's call",
		async (action) => {
			expect((await request(action)).status).toBe(200);
			expect(mocks.request.mock.calls[0][2]).not.toHaveProperty("launch");
			expect(mocks.request.mock.calls[0][3]).toMatchObject({
				token: "private-platform-token",
			});
		},
	);
	test.each(["xlarge", "", 4, null, ["large"]])(
		"a wrong machine size %j is a 400",
		async (machineType) => {
			for (const action of ["launch", "resume"]) {
				expect((await request(action, { machineType })).status).toBe(400);
			}
			expect(mocks.request).not.toHaveBeenCalled();
		},
	);
	test.each([
		["stop", {}],
		["destroy", { cleanupConfirmation: "DELETE" }],
		["info", {}],
		["exec", { command: "true" }],
		["files-write", { path: "/home/user/a", content: "x" }],
		["process-start", { command: "true", processId: "process-fixture" }],
		["process-get", { processId: "process-fixture" }],
		["process-kill", { processId: "process-fixture" }],
		["process-logs", { processId: "process-fixture", revealOutput: true }],
	])("%s refuses a machine size", async (action, input) => {
		expect((await request(action, input)).status).toBe(200);
		mocks.request.mockClear();
		expect(
			(await request(action, { ...input, machineType: "large" })).status,
		).toBe(400);
		expect(mocks.request).not.toHaveBeenCalled();
	});
	test("says that the organization may not use the size, with the code", async () => {
		mocks.request.mockResolvedValue(refusal());
		const response = await request("launch", { machineType: "large" });
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({
			message:
				"This organization may not use that machine size; nothing was started",
			code: "machine_type_not_allowed",
		});
	});
	test("any other refusal of the service carries no code", async () => {
		mocks.request.mockResolvedValue(
			Response.json({ error: "private detail" }, { status: 403 }),
		);
		const response = await request("launch", { machineType: "large" });
		expect(response.status).toBe(403);
		const body = await response.text();
		expect(body).not.toContain("machine_type_not_allowed");
		expect(body).not.toContain("private detail");
	});
}
function confidentialityTests() {
	test("stdin file contents travel only in private file body and never in returned metadata or command", async () => {
		const response = await request("files-write", {
			path: "/home/user/private-input.json",
			content: "raw-secret-from-stdin",
		});
		expect(response.status).toBe(200);
		expect(mocks.request).toHaveBeenCalledWith(
			"task-fixture",
			"files/write",
			expect.objectContaining({
				path: "/home/user/private-input.json",
				content: "raw-secret-from-stdin",
				scope: expect.objectContaining({ projectId: "project-fixture" }),
			}),
			expect.objectContaining({ token: "private-platform-token" }),
		);
		const body = mocks.request.mock.calls[0][2];
		expect(body.command).toBeUndefined();
		expect(body.launch).toBeUndefined();
		expect(await response.text()).not.toContain("raw-secret-from-stdin");
	});
	test("file byte bound is checked after UTF-8 encoding", async () => {
		expect(
			(
				await request("files-write", {
					path: "/home/user/input",
					content: "é".repeat(600000),
				})
			).status,
		).toBe(413);
		expect(mocks.request).not.toHaveBeenCalled();
	});
	test("exec output is private unless explicitly revealed", async () => {
		const hidden = await request("exec", { command: "nonsecret command" });
		expect(await hidden.json()).toEqual({
			ok: true,
			action: "exec",
			exitCode: 0,
			success: true,
			truncated: false,
		});
		const revealed = await request("exec", {
			command: "nonsecret command",
			revealOutput: true,
		});
		expect(await revealed.json()).toMatchObject({
			stdout: "private-output",
			stderr: "private-error",
		});
	});
	test("stable process start and read-only get whitelist metadata, never raw commands", async () => {
		const started = await request("process-start", {
			command: "node /home/user/operator.mjs",
			processId: "process-fixture",
		});
		expect(started.status).toBe(200);
		expect(await started.text()).not.toContain("secret-");
		expect(mocks.request).toHaveBeenCalledWith(
			"task-fixture",
			"processes/start",
			expect.objectContaining({
				options: { processId: "process-fixture" },
				command: "node /home/user/operator.mjs",
			}),
			expect.anything(),
		);
		const inspected = await request("process-get", {
			processId: "process-fixture",
		});
		expect(await inspected.json()).toEqual({
			ok: true,
			action: "process-get",
			process: {
				id: "process-fixture",
				pid: 42,
				status: "running",
				exitCode: null,
				startedAt: process.startedAt,
			},
		});
		expect(mocks.request.mock.calls.at(-1)?.[1]).toBe("processes/peek");
	});
	test("log output is explicit, bounded, and trusted-only", async () => {
		expect(
			(await request("process-logs", { processId: "process-fixture" })).status,
		).toBe(400);
		expect(
			(
				await request("process-logs", {
					processId: "process-fixture",
					revealOutput: true,
					maxBytes: 65537,
				})
			).status,
		).toBe(400);
		const response = await request("process-logs", {
			processId: "process-fixture",
			revealOutput: true,
			offset: 0,
			maxBytes: 128,
		});
		expect(response.status).toBe(200);
		expect(mocks.request.mock.calls.at(-1)?.[2]).toMatchObject({
			offset: 0,
			maxBytes: 128,
		});
		mocks.token.mockReturnValue(undefined);
		expect(
			(
				await request("process-logs", {
					processId: "process-fixture",
					revealOutput: true,
				})
			).status,
		).toBe(503);
	});
	test("missing static auth cannot turn process-get into an implicit resume", async () => {
		mocks.token.mockReturnValue(undefined);
		expect(
			(await request("process-get", { processId: "process-fixture" })).status,
		).toBe(503);
		expect(mocks.request).not.toHaveBeenCalled();
	});
	test("signed-scope fallback is created by server, never forwarded from caller auth", async () => {
		mocks.token.mockReturnValue(undefined);
		expect((await request("info")).status).toBe(200);
		expect(mocks.sign).toHaveBeenCalledWith("org-fixture", "project-fixture");
		expect(mocks.request.mock.calls[0][3].token).toBe("signed-project-scope");
	});
	test("provider errors and uncertain transport do not leak output, commands or credentials", async () => {
		mocks.request.mockResolvedValueOnce(
			Response.json({ error: "raw-secret-provider-output" }, { status: 503 }),
		);
		const failed = await request("exec", { command: "true" });
		expect(failed.status).toBe(503);
		expect(await failed.text()).not.toContain("raw-secret");
		mocks.request.mockRejectedValueOnce(new Error("raw-secret-command"));
		const uncertain = await request("exec", { command: "true" });
		expect(uncertain.status).toBe(503);
		expect(await uncertain.text()).not.toContain("raw-secret");
		expect(mocks.request).toHaveBeenCalledTimes(2);
	});
	test("operator listing is owner-scoped and filters reserved platform builds", async () => {
		mocks.sandboxes.mockResolvedValue([
			{
				id: "one",
				externalId: "task-fixture",
				status: "running",
				createdAt: new Date(),
				lastActiveAt: new Date(),
			},
			{
				id: "two",
				externalId: "ploy-build:fixture",
				status: "running",
				createdAt: new Date(),
				lastActiveAt: new Date(),
			},
		]);
		const response = await app().request(
			"/projects/project-fixture/operator-sandboxes?organizationId=org-fixture",
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			sandboxes: [{ id: "one", externalId: "task-fixture" }],
		});
		expect(mocks.manager).toHaveBeenCalledWith("user-fixture", "org-fixture");
	});
	test("operator listing hides destroyed and private execution sandboxes unless asked", async () => {
		mocks.sandboxes.mockResolvedValue([
			{
				id: "one",
				externalId: "task-fixture",
				status: "destroyed",
				destroyedReason: "provider_destroyed",
				createdAt: new Date(),
				lastActiveAt: new Date(),
			},
			{
				id: "private",
				externalId: "_ploy:private-execution:v2:physical",
				status: "running",
				destroyedReason: null,
				createdAt: new Date(),
				lastActiveAt: new Date(),
			},
		]);
		const base =
			"/projects/project-fixture/operator-sandboxes?organizationId=org-fixture";
		const where = () =>
			(mocks.sandboxes.mock.calls.at(-1) as [{ where: unknown }])[0].where;

		expect((await app().request(base)).status).toBe(200);
		expect(where()).toEqual({
			projectId: "project-fixture",
			organizationId: "org-fixture",
			status: { ne: "destroyed" },
		});

		const history = await app().request(`${base}&includeDestroyed=true`);
		expect(where()).toEqual({
			projectId: "project-fixture",
			organizationId: "org-fixture",
		});
		expect(await history.json()).toEqual({
			sandboxes: [
				expect.objectContaining({
					id: "one",
					status: "destroyed",
					destroyedReason: "provider_destroyed",
				}),
			],
		});

		expect((await app().request(`${base}&status=sleeping`)).status).toBe(200);
		expect(where()).toMatchObject({ status: { eq: "sleeping" } });
		expect((await app().request(`${base}&status=bogus`)).status).toBe(400);
		expect((await app().request(`${base}&unknown=1`)).status).toBe(400);
	});
}
describe("sandbox operator authorization", authorizationTests);
describe("sandbox operator machine size", machineTypeTests);
describe("sandbox operator confidentiality", confidentialityTests);
async function sharedMock(original: () => Promise<unknown>) {
	const actual = (await original()) as typeof SharedModule;
	return { ...actual, createSandboxToken: mocks.sign };
}
