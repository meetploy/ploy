import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAnalyticsCommand } from "./analytics.js";

const mocks = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../../lib/api-client.js", () => ({
	getApiClient: async () => ({ GET: mocks.get }),
	ApiClientError: class extends Error {
		public constructor(
			message: string,
			public status: number,
		) {
			super(message);
		}
	},
}));

beforeEach(() => {
	vi.clearAllMocks();
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	mocks.get.mockResolvedValue({
		data: { events: 3 },
		response: new Response(null, { status: 200 }),
	});
});
afterEach(() => vi.restoreAllMocks());

async function runAnalytics(args: string[]) {
	await createAnalyticsCommand()
		.exitOverride()
		.configureOutput({ writeErr: () => {} })
		.parseAsync(args, { from: "user" });
}

function analyticsCliTests() {
	it.each(["overview", "events", "export", "config"])(
		"pins %s reads to the requested project",
		async (resource) => {
			await runAnalytics([resource, "synthetic-project", "--json"]);
			expect(mocks.get).toHaveBeenCalledWith(
				`/projects/{projectId}/product-analytics/${resource}`,
				{
					params: {
						path: { projectId: "synthetic-project" },
						query: { start: undefined, end: undefined, limit: undefined },
					},
				},
			);
			expect(console.log).toHaveBeenCalledWith('{"events":3}');
		},
	);
	it("normalizes explicit UTC windows and bounds exported rows", async () => {
		await runAnalytics([
			"export",
			"synthetic-project",
			"--start",
			"2026-01-01T02:00:00+02:00",
			"--limit",
			"1000",
		]);
		expect(mocks.get.mock.calls[0][1].params.query).toEqual({
			start: "2026-01-01T00:00:00.000Z",
			end: undefined,
			limit: 1000,
		});
	});
	it.each(["2026-01-01T00:00:00", "invalid"])(
		"rejects ambiguous or invalid date %s before HTTP",
		async (value) => {
			await expect(
				runAnalytics(["overview", "synthetic-project", "--start", value]),
			).rejects.toThrow();
			expect(mocks.get).not.toHaveBeenCalled();
		},
	);
	it.each(["0", "1001", "2.5", "3x"])(
		"rejects export limit %s before HTTP",
		async (value) => {
			await expect(
				runAnalytics(["export", "synthetic-project", "--limit", value]),
			).rejects.toThrow();
			expect(mocks.get).not.toHaveBeenCalled();
		},
	);
	it("does not misrepresent a truncated export as complete", async () => {
		mocks.get.mockResolvedValue({
			data: { events: [], total: 2000, truncated: true },
			response: new Response(null, { status: 200 }),
		});
		await runAnalytics(["export", "synthetic-project"]);
		expect(console.error).toHaveBeenCalledWith(
			expect.stringContaining("not a complete export"),
		);
	});
	it("reports API errors without replay or reflected sensitive payloads", async () => {
		mocks.get.mockResolvedValue({
			error: { message: "sensitive-reflection" },
			response: new Response(null, { status: 403 }),
		});
		await expect(
			runAnalytics(["overview", "synthetic-project"]),
		).rejects.toThrow("Could not read product analytics");
		expect(mocks.get).toHaveBeenCalledOnce();
		expect(console.log).not.toHaveBeenCalled();
	});
}

describe("product analytics CLI", analyticsCliTests);
