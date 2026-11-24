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
	test("warns above 2% and 5% and pauses only above 10%", () => {
		expect(bounceWarningRate(reputation(100, 2))).toBe(0);
		expect(bounceWarningRate(reputation(100, 3))).toBe(0.02);
		expect(bounceWarningRate(reputation(100, 6))).toBe(0.05);
		expect(reputationPauseReason(reputation(100, 6))).toBeNull();
		expect(reputationPauseReason(reputation(100, 10))).toBeNull();
		expect(reputationPauseReason(reputation(100, 11))).toBe(
			"bounce rate 11.0%",
		);
	});

	test("ignores the rate while too few emails were sent", () => {
		// One bounce among 20 emails is 5%, three are 15%: neither is judged.
		expect(bounceWarningRate(reputation(20, 1))).toBeNull();
		expect(bounceWarningRate(reputation(20, 3))).toBeNull();
		expect(reputationPauseReason(reputation(20, 3))).toBeNull();
		expect(bounceWarningRate(reputation(0, 0))).toBeNull();
	});
});
