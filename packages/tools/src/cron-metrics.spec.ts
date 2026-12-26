import { beforeEach, describe, expect, test, vi } from "vitest";

import { triggerCronBinding } from "./cron-trigger.js";

const mocks = vi.hoisted(() => ({
	project: vi.fn(),
	insert: vi.fn(),
	update: vi.fn(),
	fetch: vi.fn(),
	record: vi.fn(),
	persisted: vi.fn(),
	returning: vi.fn(),
}));
vi.mock("@meetploy/instrumentation", () => ({
	runProjectWork: async (_off: boolean, fn: () => unknown) => await fn(),
	recordPlatformOperation: mocks.record,
}));
vi.mock("@meetploy/logger", () => ({
	logger: { info: vi.fn(), warn: vi.fn() },
}));
vi.mock("./handler-affinity.js", () => ({ handlerInternalFetch: mocks.fetch }));
vi.mock("@meetploy/db", () => ({
	and: vi.fn(),
	eq: vi.fn(),
	CronExecutionStatus: {
		RUNNING: "running",
		COMPLETED: "completed",
		FAILED: "failed",
	},
	ProjectStatus: { ACTIVE: "active" },
	OrganizationStatus: { ACTIVE: "active" },
	tables: { cronExecution: { id: "id", status: "status" } },
	db: {
		query: {
			project: { findFirst: mocks.project },
			cronExecution: { findFirst: mocks.persisted },
		},
		insert: () => ({ values: mocks.insert }),
		update: () => ({ set: mocks.update }),
	},
}));
const binding = {
	id: "binding",
	projectId: "project",
	bindingName: "cron",
	cronExpression: "* * * * *",
	deploymentHost: null,
} as Parameters<typeof triggerCronBinding>[0];
function registerCronMetricsTests() {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.project.mockResolvedValue({
			deploymentUrl: "local.test",
			status: "active",
			organization: { status: "active" },
		});
		mocks.insert.mockReturnValue({
			returning: async () => [{ id: "execution", status: "running" }],
		});
		mocks.update.mockReturnValue({
			where: () => ({ returning: mocks.returning }),
		});
		mocks.returning.mockResolvedValue([
			{ id: "execution", status: "completed" },
		]);
	});
	test.each([200, 500])(
		"cron HTTP %s counts one final and one attempt outcome",
		async (status) => {
			mocks.fetch.mockResolvedValue(new Response("result", { status }));
			await triggerCronBinding(binding);
			const outcome = status === 200 ? "success" : "failure";
			expect(mocks.record.mock.calls).toEqual([
				["cron", outcome],
				["cron_attempt", outcome],
			]);
		},
	);
	test("network failure counts once", async () => {
		mocks.fetch.mockRejectedValue(new Error("connection refused"));
		await triggerCronBinding(binding);
		expect(mocks.record.mock.calls).toEqual([
			["cron", "failure"],
			["cron_attempt", "failure"],
		]);
	});
	test.each([200, 500, "network"])(
		"recovery wins over late %s without double counting or returning undefined",
		async (status) => {
			if (status === "network") {
				mocks.fetch.mockRejectedValue(new Error("timeout"));
			} else {
				mocks.fetch.mockResolvedValue(
					new Response("result", { status: Number(status) }),
				);
			}
			mocks.returning.mockResolvedValue([]);
			const winner = {
				id: "execution",
				status: "failed",
				errorMessage: "Abandoned",
			};
			mocks.persisted.mockResolvedValue(winner);
			expect(await triggerCronBinding(binding)).toEqual(winner);
			expect(mocks.record).not.toHaveBeenCalled();
		},
	);
}
describe("cron terminal metrics", registerCronMetricsTests);
