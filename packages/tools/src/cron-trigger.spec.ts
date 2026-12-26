import { beforeEach, describe, expect, it, vi } from "vitest";

import { triggerCronBinding } from "./cron-trigger.js";

import type { tables } from "@meetploy/db";

vi.mock("@meetploy/instrumentation", () => ({
	runProjectWork: async (_off: boolean, fn: () => unknown) => await fn(),
	recordPlatformOperation: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	insert: vi.fn(),
	update: vi.fn(),
	delivery: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({
	CronExecutionStatus: {
		RUNNING: "running",
		COMPLETED: "completed",
		FAILED: "failed",
	},
	ProjectStatus: { ACTIVE: "active" },
	OrganizationStatus: { ACTIVE: "active" },
	tables: { cronExecution: { id: "id", status: "status" } },
	eq: vi.fn(),
	and: vi.fn(),
	db: {
		query: { project: { findFirst: mocks.project } },
		insert: () => ({ values: mocks.insert }),
		update: () => ({ set: mocks.update }),
	},
}));
vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn() },
}));
vi.mock("./handler-affinity.js", () => ({
	handlerInternalFetch: mocks.delivery,
}));
function cronBinding() {
	return {
		id: "stored-cron",
		projectId: "stored-project",
		bindingName: "MAINTAIN",
		cronExpression: "* * * * *",
		deploymentHost: null,
		enabled: false,
	} as unknown as typeof tables.projectCronBinding.$inferSelect;
}
function cronIdentityTests() {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.project.mockResolvedValue({
			id: "stored-project",
			deploymentUrl: "stored-host",
			status: "active",
			organization: { status: "active" },
		});
		mocks.insert.mockReturnValue({
			returning: async () => [{ id: "stored-execution" }],
		});
		mocks.update.mockReturnValue({
			where: () => ({ returning: async () => [{ id: "stored-execution" }] }),
		});
		mocks.delivery.mockResolvedValue(new Response("{}", { status: 200 }));
	});
	it("carries only persisted cron identity in the existing private delivery without a body", async () => {
		const binding = cronBinding();
		await triggerCronBinding(binding, {
			scheduledTime: new Date(1700000000000),
		});
		expect(mocks.delivery).toHaveBeenCalledOnce();
		const [host, path, options] = mocks.delivery.mock.calls[0];
		expect(host).toBe("stored-host");
		expect(path).toBe("/_ploy/cron/trigger");
		expect(options.headers).toMatchObject({
			"X-Ploy-Cron-Binding-Id": binding.id,
			"X-Ploy-Cron-Name": binding.bindingName,
			"X-Ploy-Cron-Execution-Id": "stored-execution",
			"X-Ploy-Cron-Scheduled-Time": "1700000000000",
		});
		expect(options).not.toHaveProperty("body");
	});
	it("follows the project's current URL instead of a stale binding host", async () => {
		const binding = {
			...cronBinding(),
			deploymentHost: "renamed-away",
		};
		await triggerCronBinding(binding);
		const [host, , options] = mocks.delivery.mock.calls[0];
		expect(host).toBe("stored-host");
		expect(options.headers).toMatchObject({ "X-Ploy-Host": "stored-host" });
		expect(mocks.insert).toHaveBeenCalledWith(
			expect.objectContaining({ deploymentHost: "stored-host" }),
		);
	});
	it("does not dispatch a deleted project", async () => {
		mocks.project.mockResolvedValue(null);
		await expect(triggerCronBinding(cronBinding())).rejects.toThrow(
			"has no project",
		);
		expect(mocks.delivery).not.toHaveBeenCalled();
	});
}
describe("private cron persisted identity", cronIdentityTests);
