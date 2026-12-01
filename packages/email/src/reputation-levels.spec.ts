import { describe, expect, test } from "vitest";

import {
	bounceWarningRate,
	MAX_BOUNCE_RATE,
	reputationPauseReason,
} from "./reputation.js";

import type { EmailReputation } from "./reputation.js";

function reputation(sent: number, bounced: number): EmailReputation {
	return {
		since: new Date("2026-11-17T00:00:00Z"),
		windowDays: 7,
		sent,
		bounced,
		complained: 0,
		bounceRate: sent > 0 ? bounced / sent : null,
		complaintRate: sent > 0 ? 0 : null,
		maxBounceRate: MAX_BOUNCE_RATE,
		maxComplaintRate: 0.0005,
		minSendsForBounceRate: 50,
	};
}

describe("bounce rate levels", () => {
	test("warns above 1% and 2% and pauses only above 5%", () => {
		expect(bounceWarningRate(reputation(100, 1))).toBe(0);
		expect(bounceWarningRate(reputation(100, 2))).toBe(0.01);
		expect(bounceWarningRate(reputation(100, 3))).toBe(0.02);
		expect(reputationPauseReason(reputation(100, 3))).toBeNull();
		expect(reputationPauseReason(reputation(100, 5))).toBeNull();
		expect(reputationPauseReason(reputation(100, 6))).toBe("bounce rate 6.0%");
	});

	test("ignores the rate while too few emails were sent", () => {
		// One bounce among 20 emails is 5%, three are 15%: neither is judged.
		expect(bounceWarningRate(reputation(20, 1))).toBeNull();
		expect(bounceWarningRate(reputation(20, 3))).toBeNull();
		expect(reputationPauseReason(reputation(20, 3))).toBeNull();
		expect(bounceWarningRate(reputation(0, 0))).toBeNull();
	});
});
