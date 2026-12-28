import { beforeEach, describe, expect, it, vi } from "vitest";

import { runBackgroundTask } from "./background-task.js";
import { renderPlatformMetrics } from "./platform-metrics.js";

const mocks = vi.hoisted(() => ({
	span: { setStatus: vi.fn(), recordException: vi.fn(), end: vi.fn() },
	withQueryTags: vi.fn(),
}));
vi.mock("@meetploy/db", () => ({ withQueryTags: mocks.withQueryTags }));
vi.mock("@opentelemetry/api", () => ({
	SpanKind: { INTERNAL: 0 },
	SpanStatusCode: { OK: 1, ERROR: 2 },
	trace: {
		getTracer: () => ({
			startActiveSpan: (
				_name: string,
				_options: unknown,
				fn: (span: typeof mocks.span) => unknown,
			) => fn(mocks.span),
		}),
	},
}));

function count(outcome: string): number {
	return Number(
		renderPlatformMetrics().match(
			new RegExp(
				`ploy_platform_operations_total\\{kind="background_task",outcome="${outcome}"\\} (\\d+)`,
			),
		)?.[1],
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.withQueryTags.mockImplementation(
		async (_tags: unknown, fn: () => Promise<unknown>) => await fn(),
	);
});

describe("background task operation metrics", () => {
	it("counts one success while preserving result, query tags and tracing", async () => {
		const before = count("success");
		const result = { ok: true };
		await expect(
			runBackgroundTask(
				{ serviceName: "test", action: "private/id" },
				async () => result,
			),
		).resolves.toBe(result);
		expect(count("success")).toBe(before + 1);
		expect(mocks.withQueryTags).toHaveBeenCalledWith(
			{ action: "private/id" },
			expect.any(Function),
		);
		expect(mocks.span.setStatus).toHaveBeenCalledWith({ code: 1 });
		expect(mocks.span.end).toHaveBeenCalledOnce();
		expect(renderPlatformMetrics()).not.toContain("private/id");
	});

	it.each([new Error("private failure"), "non-error rejection"])(
		"counts a failure and preserves the original rejection %j",
		async (error) => {
			const before = count("failure");
			await expect(
				runBackgroundTask({ serviceName: "test", action: "task" }, async () => {
					throw error;
				}),
			).rejects.toBe(error);
			expect(count("failure")).toBe(before + 1);
			expect(mocks.span.recordException).toHaveBeenCalledWith(
				expect.any(Error),
			);
			expect(mocks.span.setStatus).toHaveBeenCalledWith(
				expect.objectContaining({ code: 2 }),
			);
			expect(mocks.span.end).toHaveBeenCalledOnce();
			expect(renderPlatformMetrics()).not.toContain("private failure");
		},
	);
});
