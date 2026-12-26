import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
	WorkflowExecutionsTable,
	type WorkflowExecution,
} from "@/components/workflows/workflow-executions-table";

import {
	OrganizationLogsOffNote,
	RequestLogsOffNote,
} from "./request-logs-off-notes";

const context = vi.hoisted(() => ({
	selectedProject: null as { id: string; requestLogs: "full" | "off" } | null,
}));

vi.mock("@/lib/dashboard-context", () => ({
	useDashboardContext: () => context,
}));
vi.mock("@/hooks/useDashboardNavigation", () => ({
	useDashboardNavigation: () => ({ orgId: "org" }),
}));
vi.mock("@/components/workflows/workflow-status-badge", () => ({
	ExecutionStatusBadge: () => null,
}));

beforeAll(() => {
	vi.stubGlobal("React", React);
});
beforeEach(() => {
	context.selectedProject = null;
});

const off = { id: "quiet", name: "Quiet", requestLogs: "off" } as const;
const off2 = { id: "silent", name: "Silent", requestLogs: "off" } as const;
const full = { id: "loud", name: "Loud", requestLogs: "full" } as const;

describe("notes on pages while request logs are off", () => {
	const note = (
		project?: React.ComponentProps<typeof RequestLogsOffNote>["project"],
	) =>
		renderToStaticMarkup(
			React.createElement(RequestLogsOffNote, { place: "crons", project }),
		);

	it("uses the project of the page", () => {
		expect(note()).toBe("");
		context.selectedProject = full;
		expect(note()).toBe("");
		context.selectedProject = off;
		expect(note()).toContain(
			"off for this project. Runs have the full hour instead of their exact time.",
		);
	});

	it("uses the project a page of the organization shows", () => {
		// Outside a project the context holds the first project of the list.
		context.selectedProject = off;
		expect(note(null)).toBe("");
		expect(note(full)).toBe("");
		context.selectedProject = full;
		expect(note(off)).toContain("/dashboard/org/quiet/settings/request-logs");
	});

	it("names the projects of an organization that a list can hold", () => {
		const list = (selectedId: string | null | undefined) =>
			renderToStaticMarkup(
				React.createElement(OrganizationLogsOffNote, {
					place: "queues",
					projects: [off, full, off2],
					selectedId,
				}),
			);
		for (const all of ["all", null, undefined]) {
			expect(list(all)).toContain(
				"off for Quiet, Silent. There, messages have the full hour",
			);
		}
		expect(list("silent")).toContain("off for Silent. There, messages");
		expect(list("loud")).toBe("");
	});
});

describe("the duration of a workflow run", () => {
	const run: WorkflowExecution = {
		id: "run-with-id",
		workflowId: "w",
		workflowName: "w",
		status: "COMPLETED",
		startedAt: "2026-01-01T10:00:00.000Z",
		completedAt: "2026-01-01T10:00:00.000Z",
		durationMs: null,
		stepsCount: 1,
		stepsCompleted: 1,
		errorMessage: null,
		createdAt: "2026-01-01T10:00:00.000Z",
	};
	const cells = (change: Partial<WorkflowExecution>) =>
		renderToStaticMarkup(
			React.createElement(WorkflowExecutionsTable, {
				executions: [{ ...run, ...change }],
				isLoading: false,
				orgId: "org",
				projectId: "p",
				workflowId: "w",
			}),
		)
			.split("<td")
			.map((cell) => cell.replace(/^[^>]*>|<[^>]*>/g, ""));

	it("is off once the run has only full hours", () => {
		expect(cells({})[4]).toBe("Off");
	});

	it("is not off while a run goes on, never started, or has a duration", () => {
		const running = cells({ completedAt: null })[4];
		expect(running).not.toBe("Off");
		expect(cells({ startedAt: null })[4]).toBe(running);
		expect(cells({ durationMs: 1500 })[4]).toBe("1.5s");
	});
});
