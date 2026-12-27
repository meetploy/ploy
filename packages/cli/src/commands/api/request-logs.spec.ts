import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { requestLogsOffText } from "@meetploy/shared";

import { createRequestLogsCommand } from "./request-logs.js";

const client = { GET: vi.fn(), PATCH: vi.fn() };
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
	retentionDays: 90,
	appliesAt: null as string | null,
	changes: [],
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
			"  2026-12-26T10:00:00.000Z  full → off  Test User",
		]);
	});
});

describe("request-logs set", () => {
	it("shows every consequence before it asks, and then sends the confirmation", async () => {
		question.mockImplementation(() => {
			const { summary, items } = requestLogsOffText(90);
			for (const text of [summary, ...items.map((item) => item.text)]) {
				expect(err.join("\n")).toContain(text);
			}
			expect(client.PATCH).not.toHaveBeenCalled();
			return Promise.resolve("yes");
		});
		await run("set", "proj", "off", "--json");
		expect(question).toHaveBeenCalledTimes(1);
		expect(client.PATCH).toHaveBeenCalledWith(
			"/projects/{id}/request-log-setting",
			{ ...path, body: { requestLogs: "off", confirmRecordingStops: true } },
		);
		expect(out).toEqual([JSON.stringify(changed)]);
	});

	it.each([["no"], [""]])(
		"changes nothing after the answer '%s'",
		async (answer) => {
			question.mockResolvedValue(answer);
			await expect(run("set", "proj", "off")).rejects.toThrow("Not confirmed");
			expect(client.PATCH).not.toHaveBeenCalled();
		},
	);

	it("needs the flag where nobody can answer", async () => {
		process.stdin.isTTY = false;
		await expect(run("set", "proj", "off")).rejects.toThrow(
			"Confirm with --confirm-recording-stops",
		);
		expect(client.PATCH).not.toHaveBeenCalled();
		await run("set", "proj", "off", "--confirm-recording-stops");
		expect(question).not.toHaveBeenCalled();
		expect(err.join("\n")).toContain("until they are 90 days old");
		expect(client.PATCH).toHaveBeenCalledTimes(1);
	});

	it("turns them on without a confirmation", async () => {
		client.GET.mockResolvedValue({ data: changed, response });
		await run("set", "proj", "full");
		expect(question).not.toHaveBeenCalled();
		expect(client.PATCH).toHaveBeenCalledWith(
			"/projects/{id}/request-log-setting",
			{ ...path, body: { requestLogs: "full" } },
		);
	});

	it("changes nothing if there is nothing to change or it is not possible", async () => {
		await run("set", "proj", "full");
		expect(out[0]).toBe("Request logs: full");
		client.GET.mockResolvedValue({
			data: { ...setting, available: false },
			response,
		});
		await expect(run("set", "proj", "off")).rejects.toThrow(
			"on this installation yet",
		);
		expect(client.PATCH).not.toHaveBeenCalled();
	});

	it("says why a change was refused", async () => {
		client.PATCH.mockResolvedValue({
			error: { message: "Only owners and admins" },
			response: { status: 403 },
		});
		await expect(
			run("set", "proj", "off", "--confirm-recording-stops"),
		).rejects.toThrow("Only owners and admins");
	});
});
