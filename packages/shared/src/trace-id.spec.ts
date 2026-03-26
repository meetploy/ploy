import { describe, expect, it } from "vitest";

import {
	CLOUD_TRACE_CONTEXT_HEADER,
	extractTraceId,
	extractTraceIdFromCloudTraceContext,
	extractTraceIdFromTraceparent,
	TRACEPARENT_HEADER,
	TRACE_ID_HEADER,
} from "./trace-id.js";

describe("trace-id utilities", () => {
	describe("extractTraceIdFromTraceparent", () => {
		it("should extract trace ID from valid traceparent header", () => {
			const traceparent =
				"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
			const result = extractTraceIdFromTraceparent(traceparent);
			expect(result).toBe("0af7651916cd43dd8448eb211c80319c");
		});

		it("should return null for invalid traceparent format", () => {
			expect(extractTraceIdFromTraceparent("invalid")).toBeNull();
			expect(extractTraceIdFromTraceparent("00-short-01")).toBeNull();
			expect(extractTraceIdFromTraceparent("")).toBeNull();
		});

		it("should handle traceparent with only version and trace ID", () => {
			// This is technically invalid but we should be lenient
			const traceparent = "00-0af7651916cd43dd8448eb211c80319c";
			const result = extractTraceIdFromTraceparent(traceparent);
			expect(result).toBe("0af7651916cd43dd8448eb211c80319c");
		});
	});

	describe("extractTraceIdFromCloudTraceContext", () => {
		it("should extract trace ID from full cloud trace context", () => {
			const result = extractTraceIdFromCloudTraceContext(
				"105445aa7843bc8bf206b12000100000/1;o=1",
			);
			expect(result).toBe("105445aa7843bc8bf206b12000100000");
		});

		it("should extract trace ID without span and flags", () => {
			const result = extractTraceIdFromCloudTraceContext(
				"105445aa7843bc8bf206b12000100000",
			);
			expect(result).toBe("105445aa7843bc8bf206b12000100000");
		});

		it("should return null for empty string", () => {
			expect(extractTraceIdFromCloudTraceContext("")).toBeNull();
		});
	});

	describe("extractTraceId", () => {
		it("should extract trace ID from X-Trace-Id header (object)", () => {
			const headers = { [TRACE_ID_HEADER]: "custom-trace-123" };
			expect(extractTraceId(headers)).toBe("custom-trace-123");
		});

		it("should extract trace ID from lowercase X-Trace-Id header", () => {
			const headers = { "x-trace-id": "custom-trace-lowercase" };
			expect(extractTraceId(headers)).toBe("custom-trace-lowercase");
		});

		it("should extract trace ID from traceparent header", () => {
			const headers = {
				[TRACEPARENT_HEADER]:
					"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
			};
			expect(extractTraceId(headers)).toBe("0af7651916cd43dd8448eb211c80319c");
		});

		it("should extract trace ID from X-Cloud-Trace-Context header", () => {
			const headers = {
				[CLOUD_TRACE_CONTEXT_HEADER]: "105445aa7843bc8bf206b12000100000/1;o=1",
			};
			expect(extractTraceId(headers)).toBe("105445aa7843bc8bf206b12000100000");
		});

		it("should prefer X-Trace-Id over X-Cloud-Trace-Context", () => {
			const headers = {
				[TRACE_ID_HEADER]: "custom-trace",
				[CLOUD_TRACE_CONTEXT_HEADER]: "105445aa7843bc8bf206b12000100000/1;o=1",
			};
			expect(extractTraceId(headers)).toBe("custom-trace");
		});

		it("should prefer X-Cloud-Trace-Context over traceparent", () => {
			const headers = {
				[CLOUD_TRACE_CONTEXT_HEADER]: "105445aa7843bc8bf206b12000100000/1;o=1",
				[TRACEPARENT_HEADER]:
					"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
			};
			expect(extractTraceId(headers)).toBe("105445aa7843bc8bf206b12000100000");
		});

		it("should prefer X-Trace-Id over traceparent", () => {
			const headers = {
				[TRACE_ID_HEADER]: "custom-trace",
				[TRACEPARENT_HEADER]:
					"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
			};
			expect(extractTraceId(headers)).toBe("custom-trace");
		});

		it("should return null when no trace headers present", () => {
			expect(extractTraceId({})).toBeNull();
			expect(extractTraceId({ "content-type": "application/json" })).toBeNull();
		});

		it("should work with getter function", () => {
			const getHeader = (name: string) => {
				if (name === TRACE_ID_HEADER) {
					return "from-getter";
				}
				return null;
			};
			expect(extractTraceId(getHeader)).toBe("from-getter");
		});

		it("should handle getter returning null for all headers", () => {
			const getHeader = () => null;
			expect(extractTraceId(getHeader)).toBeNull();
		});
	});
});
