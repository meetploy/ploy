import { expect, it } from "vitest";

import { fullHour } from "./request-logs.js";

it("keeps only the full hour of a time", () => {
	const hour = "2026-12-25T18:00:00.000Z";
	for (const time of [hour, "2026-12-25T18:59:59.999Z"]) {
		expect(fullHour(new Date(time)).toISOString()).toBe(hour);
		expect(fullHour(Date.parse(time)).toISOString()).toBe(hour);
	}
	expect(fullHour(new Date(hour)).getTime()).toBe(Date.parse(hour));
});
