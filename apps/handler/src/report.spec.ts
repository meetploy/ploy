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
	report("warn", "It failed", new TypeError("secret"), { host: "secret" });
const anonymous = ["It failed", "TypeError"];
const full = [
	"It failed",
	expect.objectContaining({ message: "secret" }),
	{ host: "secret" },
];

it("writes the whole line once the request is known to be full", async () => {
	await withReports(async () => {
		line();
		decideReports("full");
		line();
	});
	expect(warn.mock.calls).toEqual([anonymous, full]);
});

it.each(["off", "unknown"] as const)(
	"writes only what kind of error it was with %s",
	async (state) => {
		await withReports(async () => {
			decideReports(state);
			line();
			report("warn", "Not found", undefined, { host: "secret" });
		});
		expect(warn.mock.calls).toEqual([anonymous, ["Not found"]]);
	},
);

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
	expect(warn.mock.calls).toEqual([full, anonymous]);
});

it("writes the whole line outside of a request", () => {
	line();
	expect(warn.mock.calls).toEqual([full]);
});
