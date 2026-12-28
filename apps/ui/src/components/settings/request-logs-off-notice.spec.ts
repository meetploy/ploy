import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, expect, it, vi } from "vitest";

import { shownCauses } from "@/components/errors/failure-causes";

import { RequestLogsOffNotice } from "./request-logs-off-notice";

const { context, useQuery } = vi.hoisted(() => ({
	context: { requestLogs: "off" },
	useQuery: vi.fn(() => ({
		data: { changes: [{ createdAt: "2026-12-26T10:00:00.000Z" }] },
	})),
}));
vi.mock("@/lib/fetch-client", () => ({ useApi: () => ({ useQuery }) }));
vi.mock("@/lib/dashboard-context", () => ({
	useDashboardContext: () => ({
		selectedOrganization: { id: "org" },
		selectedProject: { id: "proj", requestLogs: context.requestLogs },
	}),
}));

beforeAll(() => {
	vi.stubGlobal("React", React);
});

const render = () =>
	renderToStaticMarkup(
		React.createElement(RequestLogsOffNotice, null, "Why it is empty."),
	);

it("says since when request logs are off, and nothing while they are full", () => {
	context.requestLogs = "off";
	const html = render();
	expect(html).toContain(
		`since ${new Date("2026-12-26T10:00:00.000Z").toLocaleString()}`,
	);
	expect(html).toContain("Why it is empty.");
	expect(html).toContain("/dashboard/org/proj/settings/request-logs");
	context.requestLogs = "full";
	expect(render()).toBe("");
});

it("lists failures without a cause only if there are any", () => {
	expect(shownCauses([{ unknown: 0 }, {}])).not.toContain("unknown");
	expect(shownCauses([{ unknown: 0 }, { unknown: 1 }])).toContain("unknown");
});
