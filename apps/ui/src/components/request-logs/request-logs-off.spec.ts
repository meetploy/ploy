import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
	AnalyticsChart,
	AnalyticsProjectsTable,
	AnalyticsTopPaths,
	type ProjectUsageRow,
} from "@/components/analytics";
import { FailureCauseBreakdown } from "@/components/errors/failure-cause-breakdown";
import {
	shownFailureCauses,
	type FailureCauseCounts,
} from "@/components/errors/failure-causes";
import { RecentFailuresTable } from "@/components/errors/recent-failures-table";

import {
	OFF_FOR_PROJECT,
	ProjectsWithLogsOffNotice,
	RequestLogsOffNotice,
} from "./request-logs-off-notice";

const context = vi.hoisted(() => ({
	selectedProject: null as { id: string; requestLogs: string } | null,
}));

vi.mock("@/lib/dashboard-context", () => ({
	useDashboardContext: () => context,
}));
vi.mock("@/hooks/useDashboardNavigation", () => ({
	useDashboardNavigation: () => ({ orgId: "org" }),
}));

beforeAll(() => {
	vi.stubGlobal("React", React);
});

const html = (element: React.ReactElement) =>
	renderToStaticMarkup(element).replace(/<[^>]*>/g, "|");

const full: FailureCauseCounts = {
	cpuLimit: 4,
	memoryLimit: 0,
	exception: 3,
	timeout: 1,
	application: 2,
	platform: 0,
	limit: 0,
	unknown: 0,
};
const off: FailureCauseCounts = {
	...full,
	cpuLimit: null,
	memoryLimit: null,
	timeout: null,
	limit: 5,
};

describe("while request logs are off", () => {
	it("a notice says so, but not for a project with full logs", () => {
		const notice = React.createElement(RequestLogsOffNotice, null, "Because.");
		for (const selectedProject of [null, { id: "p", requestLogs: "full" }]) {
			context.selectedProject = selectedProject;
			expect(renderToStaticMarkup(notice)).toBe("");
		}
		context.selectedProject = { id: "p", requestLogs: "off" };
		const markup = renderToStaticMarkup(notice);
		expect(markup).toContain("off for this project. Because.");
		expect(markup).toContain('href="/dashboard/org/p/settings/request-logs"');
	});

	it("an organization names the projects that are left out", () => {
		const names = (count: number) =>
			html(
				React.createElement(ProjectsWithLogsOffNotice, {
					projects: Array.from({ length: count }, (_, i) => ({
						id: String(i),
						name: `P${String(i)}`,
					})),
					children: "Why.",
				}),
			);
		expect(names(0)).toBe("");
		expect(names(2)).toContain("off for P0, P1. Why.");
		expect(names(7)).toContain("P0, P1, P2, P3, P4 and 2 more. Why.");
	});

	it("charts, paths and recent failures say it instead of being empty", () => {
		const chart = { title: "T", data: [] };
		expect(
			html(
				React.createElement(AnalyticsChart, {
					...chart,
					unavailable: OFF_FOR_PROJECT,
				}),
			),
		).toContain(OFF_FOR_PROJECT);
		expect(
			html(
				React.createElement(AnalyticsTopPaths, {
					paths: [],
					emptyMessage: OFF_FOR_PROJECT,
				}),
			),
		).toContain(OFF_FOR_PROJECT);
		const failures = (isOff: boolean) =>
			html(
				React.createElement(RecentFailuresTable, {
					failures: [],
					isLoading: false,
					off: isOff,
					logsPath: "",
				}),
			);
		expect(failures(true)).toContain(OFF_FOR_PROJECT);
		expect(failures(false)).toContain("No failed requests in this period.");
	});

	it("the table of projects shows Off for the times that are not known", () => {
		const row: ProjectUsageRow = {
			id: "a",
			name: "A",
			requests: 1,
			errors: 0,
			requestBytes: 0,
			responseBytes: 0,
			cpuTime: 1,
			wallTime: null,
			avgResponseTime: null,
		};
		const table = (requestLogsOff: boolean) =>
			html(
				React.createElement(AnalyticsProjectsTable, {
					rows: [{ ...row, requestLogsOff }],
					formatDuration: (ms) => (ms === null ? "N/A" : "1ms"),
				}),
			);
		expect(table(true).match(/\|Off\|/g)).toHaveLength(2);
		expect(table(false)).not.toContain("|Off|");
		expect(table(false).match(/\|N\/A\|/g)).toHaveLength(2);
	});
});

describe("the causes of failures", () => {
	it("list what is known, and never a zero for what is not", () => {
		expect(shownFailureCauses(full)).toEqual([
			"cpuLimit",
			"memoryLimit",
			"exception",
			"timeout",
			"application",
			"platform",
		]);
		expect(shownFailureCauses(off)).toEqual([
			"limit",
			"exception",
			"application",
			"platform",
			"unknown",
		]);
	});

	it("keep the counted failures of a project that turned its logs on again", () => {
		expect(shownFailureCauses({ ...full, limit: 2 })).toContain("limit");
		expect(shownFailureCauses({ ...full, limit: 2 })).not.toContain("unknown");
	});

	it("add up to 100%, with the CPU limit of the plan", () => {
		const list = (causes: FailureCauseCounts) =>
			html(
				React.createElement(FailureCauseBreakdown, {
					causes,
					isLoading: false,
					cpuLimitNote: "Limit: 50 ms",
				}),
			);
		// 5 limit, 3 exceptions, 2 answers.
		for (const share of ["50.0", "30.0", "20.0"]) {
			expect(list(off)).toContain(`|${share}%|`);
		}
		expect(list(off)).toContain("Limit: 50 ms");
		expect(list({ ...full, limit: 2 }).match(/Limit: 50 ms/g)).toHaveLength(1);
	});
});
