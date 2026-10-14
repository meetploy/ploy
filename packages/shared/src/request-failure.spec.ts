import { describe, expect, test } from "vitest";

import { requestFailureCause } from "./request-failure.js";

describe("requestFailureCause", () => {
	test.each([
		[200, "ok", null],
		[404, "ok", null],
		[null, null, null],
		[200, "unknown", null],
		[503, "exceededCpu", "cpuLimit"],
		[503, "exceededMemory", "memoryLimit"],
		[500, "exception", "exception"],
		[200, "canceled", "timeout"],
		[200, "responseStreamDisconnected", "timeout"],
		[504, "ok", "timeout"],
		[500, "ok", "application"],
		[503, null, "application"],
		[500, "internalError", "platform"],
		[null, "loadShed", "platform"],
	] as const)("status %s, outcome %s is %s", (statusCode, outcome, cause) => {
		expect(requestFailureCause({ statusCode, outcome })).toBe(cause);
	});
});
