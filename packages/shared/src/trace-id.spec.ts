import { describe, expect, it } from "vitest";

import {
	extractTraceId,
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

		it("should reject unresolved template placeholders in X-Trace-Id", () => {
			expect(
				extractTraceId({ [TRACE_ID_HEADER]: "{http.request.trace_id}" }),
			).toBeNull();
			expect(
				extractTraceId({ [TRACE_ID_HEADER]: "{some.placeholder}" }),
			).toBeNull();
		});

		it("should reject unresolved template placeholders in traceparent", () => {
			expect(
				extractTraceId({ [TRACEPARENT_HEADER]: "{http.request.trace_id}" }),
			).toBeNull();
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
