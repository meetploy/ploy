import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { decideReports, report, withReports } from "./report.js";

const warn = vi.fn();

beforeEach(() => {
	vi.spyOn(console, "warn").mockImplementation(warn);
});
afterEach(() => {
	vi.restoreAllMocks();
	warn.mockClear();
});

const line = () =>
	report("warn", "It failed", ["It failed at secret"], new TypeError("secret"));

it("waits for the setting and then writes every line of a full request", async () => {
	await withReports(async () => {
		line();
		expect(warn).not.toHaveBeenCalled();
		decideReports("full");
		line();
	});
	expect(warn.mock.calls).toEqual([
		["It failed at secret"],
		["It failed at secret"],
	]);
});

it.each(["off", "unknown"] as const)(
	"writes only what kind of error it was with %s",
	async (state) => {
		await withReports(async () => {
			line();
			decideReports(state);
			line();
		});
		expect(warn.mock.calls).toEqual([
			["It failed", "TypeError"],
			["It failed", "TypeError"],
		]);
	},
);

it("does not lose or name what no setting was found for", async () => {
	await expect(
		withReports(async () => {
			line();
			throw new Error("before the setting");
		}),
	).rejects.toThrow("before the setting");
	expect(warn.mock.calls).toEqual([["It failed", "TypeError"]]);
});

it("keeps two requests at the same time apart", async () => {
	await Promise.all(
		(["full", "off"] as const).map(
			async (state) =>
				await withReports(async () => {
					decideReports(state);
					await new Promise((done) => setTimeout(done, 5));
					line();
				}),
		),
	);
	expect(warn.mock.calls).toEqual([
		["It failed at secret"],
		["It failed", "TypeError"],
	]);
});

it("does not repeat an error's name that is not one", async () => {
	const error = new Error("secret");
	error.name = "secret.example.test";
	await withReports(async () => {
		decideReports("off");
		report("warn", "It failed", [], error);
		report("warn", "It failed", [], "secret");
	});
	expect(warn.mock.calls).toEqual([
		["It failed", "Error"],
		["It failed", "string"],
	]);
});
