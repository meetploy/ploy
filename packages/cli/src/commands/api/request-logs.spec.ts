import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { REQUEST_LOGS_OFF_SECTIONS } from "@meetploy/shared";

import { createRequestLogsCommand } from "./request-logs.js";

const client = { GET: vi.fn(), PATCH: vi.fn(), POST: vi.fn() };
const question = vi.hoisted(() => vi.fn());

vi.mock("node:readline/promises", () => ({
	createInterface: vi.fn(() => ({ question, close: vi.fn() })),
}));
vi.mock("@/lib/api-client.js", () => ({
	getApiClient: vi.fn(() => Promise.resolve(client)),
}));

const setting = {
	requestLogs: "full",
	available: true,
	analyticsInUse: [] as string[],
	appliesAt: null as string | null,
	changes: [],
	cleanup: null,
};
const changed = {
	...setting,
	requestLogs: "off",
	appliesAt: "2026-12-26T10:00:35.000Z",
	changes: [
		{
			id: "1",
			createdAt: "2026-12-26T10:00:00.000Z",
			oldValue: "full",
			newValue: "off",
			user: { id: "u", name: "Test User" },
		},
	],
	cleanup: {
		status: "running",
		startedAt: "2026-12-26T10:00:00.000Z",
		completedAt: null,
		rows: 12,
		lastError: "The last attempt failed. It is tried again.",
	},
};
const path = { params: { path: { id: "proj" } } };
const response = { status: 200 };
const isTTY = process.stdin.isTTY;

let out: string[];
let err: string[];

function run(...args: string[]) {
	return createRequestLogsCommand().parseAsync(args, { from: "user" });
}

beforeEach(() => {
	out = [];
	err = [];
	vi.spyOn(console, "log").mockImplementation((line: string) => {
		out.push(line);
	});
	vi.spyOn(console, "error").mockImplementation((line: string) => {
		err.push(line);
	});
	vi.spyOn(process, "exit").mockImplementation((code) => {
		throw new Error(`exit ${code}: ${err.at(-1)}`);
	});
	question.mockReset();
	client.GET.mockReset().mockResolvedValue({ data: setting, response });
	client.PATCH.mockReset().mockResolvedValue({ data: changed, response });
	process.stdin.isTTY = true;
});

afterEach(() => {
	vi.restoreAllMocks();
	process.stdin.isTTY = isTTY;
});

describe("request-logs get", () => {
	it("shows the setting and its changes", async () => {
		client.GET.mockResolvedValue({ data: changed, response });
		await run("get", "proj");
		expect(out).toEqual([
			"Request logs: off",
			"Takes effect: by 2026-12-26T10:00:35.000Z",
			"Deletion of stored request data: running, 12 entries",
			"  The last attempt failed. It is tried again.",
			"  2026-12-26T10:00:00.000Z  full → off  Test User",
		]);
	});
});

describe("request-logs restart-cleanup", () => {
	it("starts the deletion over and shows its state", async () => {
		client.POST.mockReset().mockResolvedValue({ data: changed, response });
		await run("restart-cleanup", "proj", "--json");
		expect(client.POST).toHaveBeenCalledWith(
			"/projects/{id}/request-log-setting/restart-cleanup",
			path,
		);
		expect(out).toEqual([JSON.stringify(changed)]);

		client.POST.mockResolvedValue({
			error: { message: "Request logs are on" },
		});
		await expect(run("restart-cleanup", "proj")).rejects.toThrow(
			"Request logs are on",
		);
	});
});

describe("request-logs set", () => {
	it("shows every consequence before it asks, and then sends the confirmation", async () => {
		question.mockImplementation(() => {
			for (const { items } of REQUEST_LOGS_OFF_SECTIONS) {
				for (const { text } of items) {
					expect(err.join("\n")).toContain(text);
				}
			}
			expect(client.PATCH).not.toHaveBeenCalled();
			return Promise.resolve("DELETE");
		});
		await run("set", "proj", "off", "--json");
		expect(question).toHaveBeenCalledTimes(1);
		expect(client.PATCH).toHaveBeenCalledWith(
			"/projects/{id}/request-log-setting",
			{
				...path,
				body: { requestLogs: "off", deleteStoredRequestData: "DELETE" },
			},
		);
		expect(out).toEqual([JSON.stringify(changed)]);
	});

	it.each([["delete"], [""], ["yes"]])(
		"changes nothing after the answer '%s'",
		async (answer) => {
			question.mockResolvedValue(answer);
			await expect(run("set", "proj", "off")).rejects.toThrow("Not confirmed");
			expect(client.PATCH).not.toHaveBeenCalled();
		},
	);

	it("asks separately before it turns analytics off", async () => {
		client.GET.mockResolvedValue({
			data: { ...setting, analyticsInUse: ["web", "product"] },
			response,
		});
		question.mockResolvedValueOnce("no");
		await expect(run("set", "proj", "off")).rejects.toThrow("Not confirmed");
		expect(client.PATCH).not.toHaveBeenCalled();

		question.mockResolvedValueOnce("yes").mockResolvedValueOnce("DELETE");
		await run("set", "proj", "off");
		expect(err.join("\n")).toContain("web and product analytics");
		expect(client.PATCH.mock.calls[0][1].body).toEqual({
			requestLogs: "off",
			deleteStoredRequestData: "DELETE",
			turnOffAnalytics: true,
		});
	});

	it("needs both confirmations as flags without a terminal", async () => {
		process.stdin.isTTY = false;
		client.GET.mockResolvedValue({
			data: { ...setting, analyticsInUse: ["web"] },
			response,
		});
		await expect(run("set", "proj", "off")).rejects.toThrow(
			"--delete-stored-request-data DELETE --turn-off-analytics",
		);
		await expect(
			run("set", "proj", "off", "--delete-stored-request-data", "DELETE"),
		).rejects.toThrow("Confirm with --turn-off-analytics");
		await expect(
			run(
				"set",
				"proj",
				"off",
				"--turn-off-analytics",
				"--delete-stored-request-data",
				"yes",
			),
		).rejects.toThrow("Not confirmed");
		expect(client.PATCH).not.toHaveBeenCalled();

		await run(
			"set",
			"proj",
			"off",
			"--turn-off-analytics",
			"--delete-stored-request-data",
			"DELETE",
		);
		expect(question).not.toHaveBeenCalled();
		expect(client.PATCH).toHaveBeenCalledTimes(1);
	});

	it("asks nothing where there is nothing to change or it is not possible", async () => {
		await run("set", "proj", "full");
		client.GET.mockResolvedValue({
			data: { ...setting, available: false },
			response,
		});
		await expect(run("set", "proj", "off")).rejects.toThrow(
			"cannot be turned off on this installation yet",
		);
		expect(question).not.toHaveBeenCalled();
		expect(client.PATCH).not.toHaveBeenCalled();
	});

	it("turns request logs on again without a confirmation", async () => {
		client.GET.mockResolvedValue({ data: changed, response });
		client.PATCH.mockResolvedValue({ data: setting, response });
		await run("set", "proj", "full");
		expect(question).not.toHaveBeenCalled();
		expect(client.PATCH.mock.calls[0][1].body).toEqual({ requestLogs: "full" });
		expect(out).toEqual(["Request logs: full"]);
	});

	it("shows why the API refused", async () => {
		question.mockResolvedValue("DELETE");
		client.PATCH.mockResolvedValue({
			error: { message: "Web analytics is on" },
			response: { status: 409 },
		});
		await expect(run("set", "proj", "off")).rejects.toThrow(
			"exit 1: Error: Web analytics is on",
		);
	});
});
